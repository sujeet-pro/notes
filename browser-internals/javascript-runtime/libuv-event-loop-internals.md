---
title: "libuv Internals: Event Loop and Async I/O"
description: "How libuv turns kernel polling and a small thread pool into one callback API: handles and requests, the uv_run loop, the epoll, kqueue and IOCP backends, the thread pool, and where io_uring fits."
date: 2025-02-08
lastVerified: 2027-01-02
tags: [javascript, runtime, v8, nodejs, "event-loop", libuv]
---
# libuv Internals: Event Loop and Async I/O

libuv is the C library that does the waiting in Node.js. It also sits under Luvit, Julia, uvloop and Neovim. Its job is to offer one callback-based API over operating systems that disagree about how asynchronous I/O should work. The current stable release is [v1.53.0 (September 2026)](https://github.com/libuv/libuv/releases/tag/v1.53.0).

This note is the C-level view: handles and requests, the `uv_run` loop, the platform backends, the thread pool and io_uring. For the JavaScript side of the same loop (`process.nextTick`, microtasks, `setImmediate` versus timers, process exit), see [Node.js Event Loop](nodejs-event-loop.md). For the HTML specification's model, see [Browser Event Loop](browser-event-loop.md).

## Two ways of being asynchronous

libuv is non-blocking in two quite different ways, and most performance surprises come from confusing them.

| Work                         | Mechanism                            | What limits it                                      |
| :--------------------------- | :----------------------------------- | :-------------------------------------------------- |
| Sockets (TCP, UDP), pipes    | Kernel polling: epoll, kqueue, IOCP  | File descriptors, memory, time spent in callbacks   |
| Files, `getaddrinfo`, custom | Blocking calls on a pool of threads  | `UV_THREADPOOL_SIZE` (default 4, maximum 1024)      |

```mermaid
flowchart TB
    App["Application code"] --> Kind{"What kind of work?"}
    Kind -->|"network I/O"| NB["Non-blocking socket"]
    NB --> Poll["Kernel poll on the loop thread"]
    Kind -->|"files, DNS lookup, custom work"| Queue["Work queue"]
    Queue --> Pool["Worker thread makes a blocking call"]
    Poll --> CB["Callback on the loop thread"]
    Pool --> CB
```

The split is not a matter of taste. Readiness notification works well for sockets, but epoll and kqueue cannot tell you when a regular file read will finish without blocking. libuv therefore makes the blocking call on another thread and reports back to the loop ([design overview](https://docs.libuv.org/en/v1.x/design.html#file-i-o)).

Either way, your callback runs on the loop thread. Nothing in your code needs a lock unless you start threads of your own.

## The loop, handles and requests

Three abstractions carry the whole API.

### The loop

A `uv_loop_t` polls for I/O and schedules callbacks. It is meant to be tied to one thread and is **not thread-safe**. A process can run several loops, each on its own thread; the only sanctioned way to poke one from outside is [`uv_async_send`](#waking-the-loop-from-another-thread).

### Handles

A `uv_handle_t` is a long-lived object that can do something while it is active: a TCP server, a timer, a signal watcher, a child process. Concrete types such as `uv_tcp_t` or `uv_timer_t` can be cast to `uv_handle_t *` for generic calls like `uv_close`.

| Handle                                   | What it represents                                        |
| :--------------------------------------- | :-------------------------------------------------------- |
| `uv_tcp_t`, `uv_pipe_t`, `uv_tty_t`      | Byte streams, all subtypes of `uv_stream_t`               |
| `uv_udp_t`                               | A datagram socket                                         |
| `uv_timer_t`                             | A one-shot or repeating timer                             |
| `uv_idle_t`, `uv_prepare_t`, `uv_check_t` | A hook on one step of the loop                           |
| `uv_async_t`                             | A wake-up call from another thread                        |
| `uv_poll_t`                              | Readiness of a descriptor that some other library owns    |
| `uv_signal_t`                            | A signal                                                  |
| `uv_process_t`                           | A child process started with `uv_spawn`                   |
| `uv_fs_event_t`, `uv_fs_poll_t`          | Changes to a file or directory                            |

Every handle follows the same lifecycle:

1. **Allocate** the memory. It is yours, not libuv's.
2. **Initialize** with `uv_TYPE_init`, which binds the handle to a loop.
3. **Start** with `uv_TYPE_start` (or `uv_listen`, `uv_read_start` and friends). The handle is now *active*.
4. **Stop** when you no longer want events.
5. **Close** with `uv_close(handle, close_cb)`. Closing is asynchronous.

Free the memory only in `close_cb` or after it. Freeing a handle right after `uv_close` returns is a use-after-free: libuv still holds a pointer to it until the close phase.

Closing has two more consequences ([handle API](https://docs.libuv.org/en/v1.x/handle.html)):

- Requests still in flight on the handle, such as a connect or a write, are cancelled. Their callbacks run later with `UV_ECANCELED`, so the request memory must outlive the `uv_close` call too.
- A handle's memory must not move while libuv knows about it. A handle inside a struct that gets `realloc`ed, or on a stack frame that returns, is the same bug in another form.

"Active" depends on the type. A handle with a `uv_TYPE_start` function is active from that call until `uv_TYPE_stop`. A socket is active while it is doing I/O: reading, writing, connecting or listening. A `uv_async_t` is active from `uv_async_init` until it is closed. `uv_is_active` and `uv_is_closing` report the current state.

### Requests

A `uv_req_t` is a one-shot operation. Some requests act on a handle, others only need a loop:

| Request                                  | Operation                              | Needs a handle |
| :--------------------------------------- | :------------------------------------- | :------------- |
| `uv_connect_t`                           | Open a connection                      | Yes            |
| `uv_write_t`, `uv_shutdown_t`            | Write to a stream, close its write side | Yes           |
| `uv_udp_send_t`                          | Send a datagram                        | Yes            |
| `uv_fs_t`                                | A file system call                     | No             |
| `uv_getaddrinfo_t`, `uv_getnameinfo_t`   | Name resolution                        | No             |
| `uv_work_t`, `uv_random_t`               | Your own work, random bytes            | No             |

 The request carries context from the call to its completion callback, and `req->data` is a `void *` reserved for you.

A request must stay allocated until its callback has run, so a stack variable only works if the stack frame outlives the operation.

Two kinds need explicit cleanup:

- `uv_fs_t`: call `uv_fs_req_cleanup(req)` once you have read `req->result`, or the memory libuv allocated for the request leaks.
- `uv_getaddrinfo_t`: free the returned address list with `uv_freeaddrinfo`.

### What keeps the loop alive

`uv_run` keeps going while the loop is *alive*, meaning at least one of these is true:

- there are active and **referenced** handles;
- there are active requests;
- there are handles closing whose close callbacks have not run.

Handles are referenced by default. `uv_unref` takes a handle out of the liveness count without stopping it, and `uv_ref` puts it back. Both are idempotent.

```c
void uv_ref(uv_handle_t* handle);
void uv_unref(uv_handle_t* handle);
```

The classic use is a heartbeat or metrics timer: start it, `uv_unref` it, and it keeps firing for as long as something else keeps the program running, without holding the program open by itself.

### Errors

Functions that can fail return a negative number, and callbacks receive the same codes in `status`, `nread` or `req->result`. On Unix the value is the negated `errno`; on Windows libuv defines its own numbers. Compare against the `UV_E*` names and format them with `uv_strerror` or `uv_err_name`. If a function that takes a callback returns an error, that callback is never called, so free the request on the spot ([error handling](https://docs.libuv.org/en/v1.x/errors.html)).

## One iteration of `uv_run`

The [design document](https://docs.libuv.org/en/v1.x/design.html#the-i-o-loop) describes the loop in about a dozen steps. The diagram follows the order in [`src/unix/core.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/core.c):

```mermaid
flowchart TB
    Pre["Before the loop: due timers<br/>(UV_RUN_DEFAULT only)"] --> Pending
    Pending["Pending callbacks"] --> Idle["Idle handles"]
    Idle --> Prepare["Prepare handles"]
    Prepare --> Poll["Poll for I/O"]
    Poll --> More["Pending callbacks queued by poll<br/>(at most 8 passes)"]
    More --> Check["Check handles"]
    Check --> Close["Close callbacks"]
    Close --> Timers["Update now, run due timers"]
    Timers --> Alive{"Alive and not stopped?"}
    Alive -->|"yes"| Pending
    Alive -->|"no"| Exit["uv_run returns"]
```

Tutorials usually compress this to six phases: timers, pending, idle/prepare, poll, check, close. That is the same cycle, drawn with timers first.

| Step                  | What runs                                                                                                  |
| :-------------------- | :--------------------------------------------------------------------------------------------------------- |
| Pending callbacks     | Callbacks deferred to avoid running them at an awkward moment                                              |
| Idle handles          | `uv_idle_t` callbacks, on **every** iteration while active, despite the name                               |
| Prepare handles       | `uv_prepare_t` callbacks, just before the loop may block                                                   |
| Poll                  | Waits for I/O and runs the ready callbacks. This is the only step that can block                           |
| Check handles         | `uv_check_t` callbacks, just after polling. Node.js builds `setImmediate` on this step                     |
| Close callbacks       | Callbacks passed to `uv_close`                                                                             |
| Timers                | Every timer whose due time is at or before "now"                                                           |

### Timers

Timers live in a [binary min-heap](https://github.com/libuv/libuv/blob/v1.x/src/heap-inl.h). The loop caches "now" to avoid reading the clock for every operation, refreshing it after the poll and again before the timer pass (`uv_update_time` forces a refresh).

Since libuv 1.45.0, due timers run **once per iteration, after the close callbacks**. `UV_RUN_DEFAULT` adds one extra pass before entering the loop, which preserves the old behavior for timers that expired during program start-up. There is no second check in the middle of an iteration.

A timer pass first collects every expired timer and only then runs their callbacks. A timer that becomes due, or is started with a timeout of 0, while those callbacks are running waits for the next pass.

`uv_timer_start(handle, cb, timeout, repeat)` fires first after `timeout` milliseconds and then, if `repeat` is non-zero, every `repeat` milliseconds. A repeating timer is re-armed just before its callback runs, so a slow callback does not add its own duration to the interval. `uv_timer_again` restarts a repeating timer using its repeat value.

### How long the poll waits

The poll timeout is **zero** if any of these hold:

- the loop was started with `UV_RUN_NOWAIT`, or `uv_stop` has been called;
- there are no active handles or requests;
- pending callbacks or idle handles are waiting;
- handles are waiting to be closed.

Otherwise it is the time until the nearest timer is due, or infinite if there are no timers. An idle server with no timers sleeps in the kernel and uses no CPU.

The corollary: one forgotten active idle handle turns your event loop into a busy loop.

### Run modes

```c
int uv_run(uv_loop_t* loop, uv_run_mode mode);
```

| Mode             | Behavior                                                                     | Typical use                               |
| :--------------- | :---------------------------------------------------------------------------- | :---------------------------------------- |
| `UV_RUN_DEFAULT` | Iterate until the loop is no longer alive or `uv_stop` is called              | Ordinary programs                         |
| `UV_RUN_ONCE`    | One iteration; block for I/O if nothing is pending                            | Driving the loop step by step             |
| `UV_RUN_NOWAIT`  | One iteration; never block                                                    | Embedding libuv inside another event loop |

The return value is non-zero when there is still work to do. `uv_run` is not reentrant, so never call it from a callback.

### Stopping and tearing down

`uv_stop` does not abort anything. It makes `uv_run` return once the current iteration finishes; if it is called before the poll, that poll does not block. Handles stay open.

`uv_loop_close` returns `UV_EBUSY` while any request is active or any handle has not finished closing. A clean shutdown closes every handle, runs the loop once more so the close callbacks fire, then closes the loop:

```c
static void close_one(uv_handle_t* handle, void* arg) {
  if (!uv_is_closing(handle))
    uv_close(handle, NULL);   /* pass a free callback for heap handles */
}

uv_walk(loop, close_one, NULL);
uv_run(loop, UV_RUN_DEFAULT);
assert(uv_loop_close(loop) == 0);
```

The default loop from `uv_default_loop` is an ordinary loop with a global pointer. Creating it is not thread-safe.

### Embedding and fork

To run libuv inside another event loop, such as a GUI toolkit's, wait on `uv_backend_fd(loop)` with a timeout of `uv_backend_timeout(loop)` milliseconds (-1 means none), then call `uv_run(loop, UV_RUN_NOWAIT)`. The backend descriptor exists only for epoll, kqueue and event ports, and a kqueue nested inside another kqueue never reports events on some platforms ([loop API](https://docs.libuv.org/en/v1.x/loop.html); see `test/test-embed.c`).

A loop does not survive `fork` by itself. The child must call `uv_loop_fork` on every inherited loop it intends to use, or, better, create a new one. The function is marked experimental and does not exist on Windows. The thread pool resets itself through a `pthread_atfork` hook.

### Microtasks are not libuv's job

libuv has no microtask phase. The Promise job queue and `process.nextTick` belong to the program embedding libuv. Node.js drains both after each JavaScript callback, including between two timers in the same pass. A plain C program using libuv has neither. The ordering rules are covered in [Node.js Event Loop](nodejs-event-loop.md).

## Kernel backends

### Readiness versus completion

Operating systems offer two models:

- **Readiness (reactor)**: the kernel says "this socket is readable", and your code then calls `read`. This is epoll on Linux and kqueue on the BSDs and macOS.
- **Completion (proactor)**: you hand the kernel a buffer and say "read into this", and it tells you when the data is there. This is I/O completion ports (IOCP) on Windows.

libuv's API is completion-style everywhere. On readiness-based systems it does the `read` for you before calling back:

```mermaid
sequenceDiagram
    participant App as Your code
    participant UV as libuv on the loop thread
    participant Kernel as Linux kernel

    App->>UV: uv_read_start(stream, alloc_cb, read_cb)
    UV->>Kernel: register fd for EPOLLIN
    UV->>Kernel: epoll_pwait(timeout)
    Note over Kernel: Thread sleeps until data arrives
    Kernel-->>UV: fd is readable
    UV->>App: alloc_cb(handle, suggested_size, buf)
    UV->>Kernel: read(fd, buf->base, buf->len)
    Kernel-->>UV: byte count, EAGAIN or end of file
    UV->>App: read_cb(stream, nread, buf)
```

This is why reading takes two callbacks. libuv asks you for a buffer only when there is something to put in it, so ten thousand idle connections do not each need a buffer sitting in memory.

### epoll (Linux)

Each loop creates one epoll instance with `epoll_create1`, manages its interest list with `epoll_ctl` and blocks in `epoll_pwait`. The code is in [`src/unix/linux.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/linux.c).

Registration is lazy. Starting to read or write only puts the watcher on a queue in the loop; the queued `epoll_ctl` changes are applied just before the next poll. One `epoll_pwait` collects at most 1,024 events, and when a call comes back full the loop polls again without blocking, up to 48 rounds, before moving on so that timers and close callbacks are not starved.

Streams, TCP and UDP use **level-triggered** mode ([issue #1177](https://github.com/libuv/libuv/issues/1177)): the kernel keeps reporting the descriptor while data remains, so libuv does not have to drain it completely in one go. Since v1.53.0 the internal wake-up `eventfd` is the exception. It is registered edge-triggered, so libuv no longer has to read it on every wake-up.

### kqueue (macOS and BSD)

`kevent` registers changes and collects events in a single call. kqueue also watches more than descriptors: file changes (`EVFILT_VNODE`), signals and timers are all events. libuv's file watcher, `uv_fs_event_t`, uses kqueue for individual files and, on macOS, FSEvents for directories. The backend lives in [`src/unix/kqueue.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/kqueue.c).

### IOCP (Windows)

The flow has four steps:

1. Create a completion port with `CreateIoCompletionPort`.
2. Associate sockets and pipes with it.
3. Start an operation such as `ReadFile` or `WSASend`, passing an `OVERLAPPED` structure. The call returns immediately.
4. The kernel posts a completion packet to the port when the operation finishes, and the loop collects packets in batches with `GetQueuedCompletionStatusEx`.

IOCP is designed so that a pool of threads can service one port. libuv deliberately does not do that: one loop, one thread, the same programming model on every platform. File system calls go to the thread pool on Windows too.

### Side by side

|                     | epoll                          | kqueue                          | IOCP                                                    |
| :------------------ | :----------------------------- | :------------------------------ | :------------------------------------------------------ |
| Model               | Readiness                      | Readiness                       | Completion                                              |
| Core calls          | `epoll_ctl`, `epoll_pwait`     | `kevent`                        | `CreateIoCompletionPort`, `GetQueuedCompletionStatusEx` |
| Who moves the bytes | libuv, after the notification  | libuv, after the notification   | The kernel, before the notification                     |
| File I/O in libuv   | Thread pool (io_uring opt-in)  | Thread pool                     | Thread pool                                             |

SunOS (event ports) and AIX have backends of their own.

### `uv_poll_t`: readiness for other people's sockets

Libraries that do their own reads and writes, such as c-ares or libssh2, only need to know when their socket is ready. `uv_poll_t` gives them that (`UV_READABLE`, `UV_WRITABLE`, `UV_DISCONNECT`, `UV_PRIORITIZED`) ([poll handle](https://docs.libuv.org/en/v1.x/poll.html)). Four rules apply:

- Readiness can be spurious, so always handle `EAGAIN`.
- Never run two active poll handles on one socket; libuv may busy-loop.
- Call `uv_poll_stop` or `uv_close` before closing the descriptor. Otherwise the number can be reused and you end up polling a different socket.
- Windows can only poll sockets.

For your own sockets use the stream and UDP handles, which are faster.

## Streams and TCP

A `uv_tcp_t` is used for both listening sockets and connections. The two lifecycles:

| Server                                                        | Client                                      |
| :------------------------------------------------------------ | :------------------------------------------ |
| `uv_tcp_init`                                                 | `uv_tcp_init`                               |
| `uv_tcp_bind`                                                 | `uv_tcp_connect` with a `uv_connect_t`      |
| `uv_listen` with a connection callback                        | In the connect callback, check `status`     |
| In the callback, `uv_tcp_init` a new handle and `uv_accept` into it | `uv_read_start`, `uv_write`           |
| `uv_read_start` on the new handle                             | `uv_shutdown`, then `uv_close`              |

An echo server shows who owns which memory:

```c
typedef struct {
  uv_write_t req;
  uv_buf_t buf;
} echo_t;

static void free_handle(uv_handle_t* handle) { free(handle); }

static void alloc_cb(uv_handle_t* handle, size_t suggested, uv_buf_t* buf) {
  buf->base = malloc(suggested);
  buf->len = buf->base ? suggested : 0;  /* 0 makes read_cb get UV_ENOBUFS */
}

static void write_done(uv_write_t* req, int status) {
  echo_t* echo = (echo_t*) req;
  free(echo->buf.base);
  free(echo);
}

static void read_cb(uv_stream_t* client, ssize_t nread, const uv_buf_t* buf) {
  if (nread > 0) {
    echo_t* echo = malloc(sizeof(*echo));
    if (echo != NULL) {
      echo->buf = uv_buf_init(buf->base, nread);
      if (uv_write(&echo->req, client, &echo->buf, 1, write_done) == 0)
        return;                          /* the write owns the bytes now */
      free(echo);
    }
  }
  if (nread != 0)                        /* UV_EOF, a read or a write error */
    uv_close((uv_handle_t*) client, free_handle);
  free(buf->base);
}

static void on_connection(uv_stream_t* server, int status) {
  if (status < 0) return;
  uv_tcp_t* client = malloc(sizeof(*client));
  uv_tcp_init(server->loop, client);
  if (uv_accept(server, (uv_stream_t*) client) == 0)
    uv_read_start((uv_stream_t*) client, alloc_cb, read_cb);
  else
    uv_close((uv_handle_t*) client, free_handle);
}

int main(void) {
  uv_loop_t* loop = uv_default_loop();
  uv_tcp_t server;
  struct sockaddr_in addr;

  uv_tcp_init(loop, &server);
  uv_ip4_addr("0.0.0.0", 7000, &addr);
  uv_tcp_bind(&server, (const struct sockaddr*) &addr, 0);

  int err = uv_listen((uv_stream_t*) &server, 128, on_connection);
  if (err != 0) {
    fprintf(stderr, "listen: %s\n", uv_strerror(err));
    return 1;
  }
  return uv_run(loop, UV_RUN_DEFAULT);
}
```

The behavior below is that of the Unix implementation in [`src/unix/stream.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/stream.c) and `tcp.c`; Windows reaches the same API through IOCP.

### Accepting

- **"Address in use" arrives late.** `uv_tcp_bind` holds back `EADDRINUSE`, and `uv_listen` or `uv_tcp_connect` reports it. Check their return values, not only the bind's.
- **Not accepting is backpressure.** libuv accepts one connection, then runs your callback. If the callback returns without calling `uv_accept`, libuv stops watching the listening socket until you do.
- **Out of descriptors.** On `EMFILE` or `ENFILE`, libuv closes a spare descriptor it keeps in reserve, accepts every pending connection and closes each at once, then reopens the spare. Clients see an immediate close instead of hanging in the backlog. The source notes that this is not reliable if another thread can open files at the same moment.

### Reading

- `alloc_cb` receives a suggested size (65,536 bytes in most cases), which you may ignore. It must not stop or close the handle it was called for.
- `read_cb` gets a positive byte count, a negative error (`UV_EOF` at end of stream), or 0, which means the same as `EAGAIN` and is not an error. The buffer is yours to free in every case.
- After an error, call `uv_read_stop` or `uv_close`. Reading again is undefined.
- libuv performs at most 32 reads on a stream per wake-up, so a fast peer cannot starve everything else.

### Writing and backpressure

If nothing is already queued, `uv_write` tries the system call immediately. What does not fit is queued, and libuv waits for the socket to become writable. Either way the callback runs later, from the pending queue, never inside `uv_write`.

- libuv copies the array of `uv_buf_t`, **not the bytes**. The bytes must stay untouched until the callback.
- Nothing limits the queue. A peer that reads slowly makes it grow without bound, so watch `uv_stream_get_write_queue_size`, call `uv_read_stop` on whatever produces the data above a high-water mark, and resume from the write callback.
- `uv_try_write` writes what it can right now without queuing, and returns the byte count (possibly partial) or `UV_EAGAIN`.

### Shutting down

`uv_shutdown` closes only the write side: it waits for queued writes, then shuts down, which tells the peer that no more data is coming. You can still read. `uv_close` discards the handle and cancels pending writes. `uv_tcp_close_reset` sends a TCP RST instead of closing gracefully; libuv does not allow mixing it with `uv_shutdown` ([TCP handle](https://docs.libuv.org/en/v1.x/tcp.html)).

### Socket options

| Call or flag                  | Effect                                                                           |
| :---------------------------- | :------------------------------------------------------------------------------- |
| `uv_tcp_nodelay`              | Disable Nagle's algorithm                                                        |
| `uv_tcp_keepalive`            | Probe after `delay` idle seconds, then 10 probes 1 second apart                  |
| `uv_tcp_keepalive_ex`         | Also set the probe interval and count (1.52.0)                                   |
| `uv_tcp_simultaneous_accepts` | Trade accept rate against even load across processes                             |
| `UV_TCP_REUSEPORT` (bind)     | Let several listeners share a port with kernel load balancing (1.49.0; not on every platform) |
| `UV_TCP_IPV6ONLY` (bind)      | Turn off dual-stack                                                              |

## The thread pool

### What runs on it

| Work                                | Examples                                               |
| :---------------------------------- | :----------------------------------------------------- |
| Every asynchronous `uv_fs_*` call   | `uv_fs_open`, `uv_fs_read`, `uv_fs_stat`               |
| Name resolution                     | `uv_getaddrinfo`, `uv_getnameinfo`                     |
| Random bytes                        | `uv_random`                                            |
| Your own work                       | `uv_queue_work`                                        |

Node.js uses `uv_queue_work` for CPU-heavy built-ins such as `crypto.pbkdf2`, `crypto.scrypt` and asynchronous `zlib`. Network I/O never touches the pool.

### Size and start-up

- There is **one pool per process**, shared by every loop.
- The size comes from `UV_THREADPOOL_SIZE`: default 4, maximum 1024 (raised from 128 in v1.30.0).
- Threads are created on the first call that needs them. After that the size is fixed, and changing the variable does nothing.
- Each thread gets an 8 MB stack (since v1.45.0) and is named `libuv-worker` (since v1.50.0), which helps in a debugger or profiler ([thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)).

Resizing at run time is not available. A proposal to turn the pool into a handle with minimum and maximum thread counts ([LEP-004](https://github.com/libuv/leps/blob/master/004-threadpool-handle.md)) was rejected in 2016 in favour of a pluggable API for threaded work.

There is no universal right size. CPU-bound tasks such as password hashing gain little beyond the number of cores. Tasks that mostly wait, such as reads from slow or network-attached storage, can use many more threads than cores. Measure, and remember that every thread costs stack address space and scheduler time.

### Inside the pool

The pool is a global queue guarded by one mutex and one condition variable ([`src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)). A finished worker does not run your callback. It appends the request to a queue that belongs to the submitting loop and calls `uv_async_send`, so completions are delivered during that loop's poll step, possibly several per wake-up.

### DNS is capped at half the pool

Not every task is treated equally. libuv marks `getaddrinfo` and `getnameinfo` as *slow I/O*, keeps them in a second queue with a single placeholder in the main one, and lets them occupy at most `(size + 1) / 2` threads, which is 2 of the default 4. A stalled DNS server therefore cannot take the whole pool, but it can take half of it, and DNS lookups queue behind each other.

File operations and `uv_queue_work` have no such cap. Four slow reads on a hung network mount stop everything else that needs the pool.

### The `uv_queue_work` lifecycle

```c
typedef struct {
  uv_work_t req;
  const char* input;
  unsigned long result;
} job_t;

static void hash_work(uv_work_t* req) {          /* worker thread */
  job_t* job = req->data;
  job->result = expensive_hash(job->input);
}

static void hash_done(uv_work_t* req, int status) {  /* loop thread */
  job_t* job = req->data;
  if (status != UV_ECANCELED)
    printf("%lu\n", job->result);
  free(job);
}

static void submit(uv_loop_t* loop, const char* input) {
  job_t* job = malloc(sizeof(*job));
  job->req.data = job;
  job->input = input;
  if (uv_queue_work(loop, &job->req, hash_work, hash_done) != 0)
    free(job);
}
```

```mermaid
sequenceDiagram
    participant L as Loop thread
    participant Q as Work queue
    participant W as Worker thread

    L->>Q: uv_queue_work
    Q->>W: next free worker takes it
    W->>W: run work_cb
    W-->>L: uv_async_send
    L->>L: run after_work_cb
```

`work_cb` runs on a worker and must not call loop or handle functions. `after_work_cb` runs on the loop thread, where it is safe to use them again.

### Cancellation

`uv_cancel` removes a pool request only while it is still queued. It returns 0 and the callback later runs with `UV_ECANCELED` (for `uv_fs_t`, in `req->result`), or it returns `UV_EBUSY` because a worker already has the task, and nothing can interrupt it. Do not free the request until its callback has run.

It accepts `uv_work_t`, `uv_fs_t`, `uv_getaddrinfo_t`, `uv_getnameinfo_t` and `uv_random_t`. Since v1.53.0 it also accepts `uv_write_t`, where a write already under way may finish partially; `uv_write_nwritten` says how far it got ([request API](https://docs.libuv.org/en/v1.x/request.html)).

## Files, DNS and file watching

### `uv_fs_t`

Each `uv_fs_*` call takes a request. With a callback it runs on the pool; with `NULL` in place of the callback it runs synchronously on the calling thread and returns the result. `req->result` holds the byte count, the descriptor or a negative error, and `req->ptr` holds data such as the target of a `readlink`. Chaining callbacks builds a non-blocking pipeline:

```c
static uv_fs_t req;
static uv_file fd;
static char data[4096];
static void on_read(uv_fs_t* r);

static void on_close(uv_fs_t* r) { uv_fs_req_cleanup(r); }

static void read_next(uv_loop_t* loop) {
  uv_buf_t buf = uv_buf_init(data, sizeof(data));
  uv_fs_read(loop, &req, fd, &buf, 1, -1, on_read);  /* -1: current position */
}

static void on_read(uv_fs_t* r) {
  ssize_t n = r->result;               /* 0 at end of file, < 0 on error */
  uv_loop_t* loop = r->loop;
  uv_fs_req_cleanup(r);
  if (n > 0) {
    fwrite(data, 1, n, stdout);
    read_next(loop);
  } else {
    if (n < 0) fprintf(stderr, "read: %s\n", uv_strerror(n));
    uv_fs_close(loop, &req, fd, on_close);
  }
}

static void on_open(uv_fs_t* r) {
  ssize_t result = r->result;
  uv_loop_t* loop = r->loop;
  uv_fs_req_cleanup(r);
  if (result < 0) {
    fprintf(stderr, "open: %s\n", uv_strerror(result));
    return;
  }
  fd = result;
  read_next(loop);
}

/* uv_fs_open(loop, &req, "/etc/hosts", UV_FS_O_RDONLY, 0, on_open); */
```

Reusing one request is safe here because each step reads what it needs and cleans up before starting the next. For asynchronous calls libuv copies the path and the array of buffers, but the buffers' contents belong to you until the callback.

### `uv_getaddrinfo_t`

```c
static void on_resolved(uv_getaddrinfo_t* req, int status, struct addrinfo* res) {
  if (status < 0) {                    /* res is NULL */
    fprintf(stderr, "resolve: %s\n", uv_err_name(status));
    return;
  }
  /* connect using res->ai_addr */
  uv_freeaddrinfo(res);
}

/* inside some function; `resolver` must outlive the lookup */
struct addrinfo hints = { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM };
uv_getaddrinfo(loop, &resolver, on_resolved, "example.com", "443", &hints);
```

Either the host or the service may be `NULL`, not both. Resolver failures arrive as `UV_EAI_*` codes. As with files, a `NULL` callback makes the call synchronous ([DNS utilities](https://docs.libuv.org/en/v1.x/dns.html)).

### Watching files: events or polling

|                | `uv_fs_event_t`                                              | `uv_fs_poll_t`                              |
| :------------- | :----------------------------------------------------------- | :------------------------------------------ |
| How            | Kernel notifications: inotify, FSEvents or kqueue, `ReadDirectoryChangesW` | Calls `stat` at an interval you choose |
| Callback gets  | A file name and `UV_RENAME` or `UV_CHANGE`                   | The previous and current `uv_stat_t`        |
| Cost           | Idle until something changes                                 | A thread pool task per file per interval    |
| Use it when    | The file system supports notifications                       | It does not, as with many network mounts    |

Edge cases for [`uv_fs_event_t`](https://docs.libuv.org/en/v1.x/fs_event.html):

- The file name can be `NULL`, for example when the system's change buffer overflows. Rescan the directory.
- `UV_FS_EVENT_RECURSIVE` is supported only on macOS and Windows.
- On macOS, changes made just before `uv_fs_event_start` may still be reported.
- On Linux, each watch counts against a per-user inotify limit; exceeding it makes the start fail with `ENOSPC` ([inotify_add_watch](https://man7.org/linux/man-pages/man2/inotify_add_watch.2.html)).

For [`uv_fs_poll_t`](https://docs.libuv.org/en/v1.x/fs_poll.html), sub-second intervals miss changes on many file systems. A missing file is reported once with a negative status, and the watcher stays silent until something changes.

## io_uring on Linux

io_uring is Linux's completion-based interface: submissions and completions pass through ring buffers shared with the kernel. libuv uses it for two unrelated things, with different defaults.

| Use                    | What it does                                                | Default                          |
| :--------------------- | :---------------------------------------------------------- | :------------------------------- |
| Batching `epoll_ctl`   | Submits many interest-list changes with fewer system calls  | On, where the kernel supports it |
| File operations        | A kernel SQPOLL thread does file I/O instead of the pool    | Off                              |

Batching has ignored the `UV_USE_IO_URING` environment variable since v1.50.0 ([issue #4616](https://github.com/libuv/libuv/issues/4616)).

The file path needs **both** a loop option and the environment variable:

```mermaid
flowchart TB
    Op["uv_fs_* request"] --> Flag{"Loop configured with<br/>UV_LOOP_USE_IO_URING_SQPOLL?"}
    Flag -->|"no"| Pool["Thread pool"]
    Flag -->|"yes"| Env{"UV_USE_IO_URING<br/>greater than 0?"}
    Env -->|"no"| Pool
    Env -->|"yes"| Ring["io_uring SQPOLL,<br/>if the kernel supports the operation"]
```

### How it got here

- **v1.45.0** added io_uring for file operations, enabled by default. When the feature merged, its commit [reported an 8× throughput gain](https://www.phoronix.com/news/libuv-io-uring). Read that as a best case, not a benchmark of your workload.
- **February 2024**: [CVE-2024-22017](https://github.com/libuv/libuv/issues/4416) showed that `setuid()` did not apply to an io_uring instance created earlier, so a process that had "dropped" privileges could still do file I/O with the old ones. Node.js [disabled libuv's io_uring support by default](https://nodejs.org/en/blog/release/v20.11.1).
- **v1.49.0** [disabled SQPOLL by default](https://github.com/libuv/libuv/pull/4492) because behavior varied with kernel version and load, and was hard to debug. There had also been reports of [performance regressions](https://github.com/libuv/libuv/issues/4308).

### Platform limits

- The ring setup needs a kernel with 5.13-level features.
- `link`, `mkdir` and `symlink` need 5.15 or later through io_uring; `ftruncate` needs 6.9 or later.
- io_uring is compiled out on Android (blocked by seccomp), 32-bit ARM and PowerPC64 (kernel bugs and crashes).

### Not used for network I/O

Sockets still go through epoll. An [open proposal](https://github.com/libuv/libuv/issues/4044) to use io_uring for the network identified a mismatch in designs: io_uring is at its best with batched multishot requests and kernel-managed buffers, while libuv hands you each piece of data immediately and leaves memory management to you.

## Waking the loop from another thread

Calling `uv_timer_start` or `uv_write` from a foreign thread is a race. The supported route is a `uv_async_t` handle: initialize it on the loop, then call `uv_async_send` from anywhere. It is also async-signal-safe. The wake-up primitive is an `eventfd` on Linux, an `EVFILT_USER` event on macOS and the BSDs that support it, a pipe on other Unix systems, and a completion packet on Windows.

**Sends are coalesced.** Several calls before the loop wakes may produce a single callback. The guarantee is "at least once after a send", not "once per send", so the handle is a doorbell and cannot carry messages. Put the messages in your own queue:

1. Producer: lock a mutex, push the item, unlock, call `uv_async_send`.
2. Loop thread, in the async callback: lock, take the **whole** queue, unlock, then process it.

Processing one item per callback is the usual bug here. It works in testing and strands items under load.

```c
typedef struct job_s { struct job_s* next; /* payload */ } job_t;

static uv_mutex_t lock;
static job_t* head;
static job_t** tail = &head;
static uv_async_t wake;

void submit(job_t* job) {              /* any thread */
  job->next = NULL;
  uv_mutex_lock(&lock);
  *tail = job;
  tail = &job->next;
  uv_mutex_unlock(&lock);
  uv_async_send(&wake);
}

static void drain(uv_async_t* handle) {  /* loop thread */
  uv_mutex_lock(&lock);
  job_t* batch = head;
  head = NULL;
  tail = &head;
  uv_mutex_unlock(&lock);

  while (batch != NULL) {
    job_t* next = batch->next;
    process(batch);
    batch = next;
  }
}

/* at start-up: uv_mutex_init(&lock); uv_async_init(loop, &wake, drain); */
```

Two consequences of the handle's lifetime: it keeps the loop alive until you close or unreference it, and every producer must have stopped before you close it.

### Threads and synchronization

libuv also ships a portable, pthreads-like toolkit ([threading utilities](https://docs.libuv.org/en/v1.x/threading.html)):

| Primitive      | Main calls                                                      | Note                                                      |
| :------------- | :-------------------------------------------------------------- | :-------------------------------------------------------- |
| `uv_thread_t`  | `uv_thread_create`, `_create_ex`, `_join`, `_detach`            | `_create_ex` sets the stack size                          |
| `uv_mutex_t`   | `_init`, `_init_recursive`, `_lock`, `_trylock`, `_unlock`      | Not recursive unless asked for                            |
| `uv_rwlock_t`  | `_rdlock`, `_wrlock` and their `try` forms                      | Many readers or one writer                                |
| `uv_sem_t`     | `_init`, `_post`, `_wait`, `_trywait`                           | Counting semaphore                                        |
| `uv_cond_t`    | `_wait`, `_timedwait`, `_signal`, `_broadcast`                  | Wakeups can be spurious: re-check the condition in a loop |
| `uv_barrier_t` | `_init`, `_wait`                                                | `_wait` returns > 0 in one thread, which can destroy it   |
| `uv_once_t`    | `uv_once` with `UV_ONCE_INIT`                                   | Concurrent callers block until the function has run       |
| `uv_key_t`     | `uv_key_create`, `_set`, `_get`                                 | Thread-local storage; the number of keys is limited       |

## Signals

`uv_signal_t` turns a signal into an ordinary loop callback, so you can run normal code in response rather than the tiny set of async-signal-safe functions. On Unix, libuv's real signal handler only writes a small message into a pipe owned by each watching loop; the loop reads it during the poll and runs your callback. Every handle watching that signal is called, on every loop.

```c
static void on_sigint(uv_signal_t* handle, int signum) {
  uv_stop(handle->loop);
}

uv_signal_t sig;
uv_signal_init(loop, &sig);
uv_signal_start(&sig, on_sigint, SIGINT);
uv_unref((uv_handle_t*) &sig);   /* don't stay alive just to watch */
```

While a watcher is started, the signal no longer has its default effect, so a `SIGINT` handler that does not stop or exit leaves Ctrl+C doing nothing. `uv_signal_start_oneshot` removes the watcher as soon as the signal arrives.

On Windows, libuv [emulates a few signals](https://docs.libuv.org/en/v1.x/signal.html):

- `SIGINT` for Ctrl+C (not delivered in raw terminal mode) and `SIGBREAK` for Ctrl+Break.
- `SIGHUP` when the console window closes. The process then has about 10 seconds before Windows kills it.
- `SIGWINCH` on console resize, on a best-effort basis.
- Watchers for `SIGTERM`, `SIGKILL`, `SIGABRT`, `SIGFPE`, `SIGILL` and `SIGSEGV` can be created but never fire.

On every platform, `SIGKILL` and `SIGSTOP` cannot be caught. Handling `SIGSEGV`, `SIGBUS`, `SIGFPE` or `SIGILL` through libuv is undefined behavior: the process is already broken. On Linux, signals 32 and 33 belong to the pthreads implementation.

## What goes wrong in practice

| Symptom                                     | Likely cause                                               |
| :------------------------------------------ | :--------------------------------------------------------- |
| File or DNS latency climbs while CPU is low | Thread pool saturated                                      |
| All callbacks are late                      | One callback is blocking the loop thread                   |
| 100% CPU while idle                         | An idle handle left active, forcing a zero poll timeout    |
| Program will not exit                       | A referenced handle is still active                        |
| Program exits too early                     | The only remaining handle was unreferenced                 |
| Memory grows with file activity             | Missing `uv_fs_req_cleanup`                                |
| Crash shortly after closing a handle        | Memory freed before the close callback                     |
| Memory grows under a slow consumer          | Unbounded stream write queue                               |
| Listening socket stops accepting            | A connection callback returned without `uv_accept`         |
| Connections open and close immediately      | Out of file descriptors; libuv is shedding load            |
| `uv_loop_close` returns `UV_EBUSY`          | Handles still open or requests still pending               |

## References

- [libuv design overview](https://docs.libuv.org/en/v1.x/design.html)
- [libuv loop API](https://docs.libuv.org/en/v1.x/loop.html)
- [libuv handle API](https://docs.libuv.org/en/v1.x/handle.html) and [request API](https://docs.libuv.org/en/v1.x/request.html)
- [libuv stream](https://docs.libuv.org/en/v1.x/stream.html) and [TCP handles](https://docs.libuv.org/en/v1.x/tcp.html)
- [libuv file system operations](https://docs.libuv.org/en/v1.x/fs.html), [FS events](https://docs.libuv.org/en/v1.x/fs_event.html), [FS polling](https://docs.libuv.org/en/v1.x/fs_poll.html)
- [libuv threading utilities](https://docs.libuv.org/en/v1.x/threading.html), [signals](https://docs.libuv.org/en/v1.x/signal.html), [poll handle](https://docs.libuv.org/en/v1.x/poll.html), [errors](https://docs.libuv.org/en/v1.x/errors.html)
- [libuv thread pool](https://docs.libuv.org/en/v1.x/threadpool.html)
- [libuv timer handle](https://docs.libuv.org/en/v1.x/timer.html)
- [libuv async handle](https://docs.libuv.org/en/v1.x/async.html)
- [libuv DNS utility functions](https://docs.libuv.org/en/v1.x/dns.html)
- [libuv source](https://github.com/libuv/libuv): `src/unix/core.c`, `src/unix/stream.c`, `src/unix/tcp.c`, `src/threadpool.c`, `src/unix/linux.c`
- [Node.js: The event loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Colin Ihrig: Introduction to libuv (talk)](https://youtu.be/_c51fcXRLGw)
