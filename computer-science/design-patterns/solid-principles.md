---
title: SOLID Principles
description: "The five object-oriented design principles in TypeScript, with an example for each, the signs that one is being broken, and when applying it is not worth it."
date: 2022-06-05
lastVerified: 2027-01-02
tags: ["computer-science", "design-patterns"]
---

# SOLID Principles

SOLID is a set of five principles for object-oriented design. Robert C. Martin collected them, and Michael Feathers [coined the acronym](https://en.wikipedia.org/wiki/SOLID). All five are about the same problem: a change in one place should not force changes, or surprises, in many others.

| Letter | Principle             | Short version                                      |
| :----- | :-------------------- | :------------------------------------------------- |
| S      | Single Responsibility | One reason to change                               |
| O      | Open/Closed           | Add behaviour without editing what works           |
| L      | Liskov Substitution   | A subtype must keep the base type's promises       |
| I      | Interface Segregation | Do not make clients depend on methods they ignore  |
| D      | Dependency Inversion  | Depend on abstractions, not on concrete details    |

## Single Responsibility Principle

A class or module should have one, and only one, [reason to change](https://blog.cleancoder.com/uncle-bob/2014/05/08/SingleReponsibilityPrinciple.html). "Does one thing" is too vague to apply. Ask instead who would request a change, and keep together what changes for the same reason.

A logger answers two separate questions: **what** should be written, and **where** it should go. Keep them apart.

```typescript
type Formatter = (level: string, message: string) => string

interface Sink {
  write(line: string): void
}

const jsonFormat: Formatter = (level, message) => JSON.stringify({ level, message })

const consoleSink: Sink = { write: (line) => console.log(line) }

class Logger {
  constructor(
    private format: Formatter,
    private sink: Sink,
  ) {}

  log(level: string, message: string): void {
    this.sink.write(this.format(level, message))
  }
}
```

A new log format and a new destination are now independent changes.

**Signs of trouble:** a large class that many unrelated tasks keep editing, or a name that needs "and" to describe it. With small classes the line is blurrier, and splitting further can scatter one idea across five files.

## Open/Closed Principle

> Software entities should be open for extension, but closed for modification.

The idea goes back to [Bertrand Meyer](https://blog.cleancoder.com/uncle-bob/2014/05/12/TheOpenClosedPrinciple.html) (1988). You should be able to add a behaviour by adding code, through inheritance, composition or a plug-in mechanism, without editing code that already works.

Before, every new shape means editing `area`:

```typescript
type Shape = { kind: "circle"; radius: number } | { kind: "square"; side: number }

function area(shape: Shape): number {
  if (shape.kind === "circle") return Math.PI * shape.radius ** 2
  return shape.side ** 2
}
```

After, a new shape is a new class:

```typescript
interface Shape {
  area(): number
}

class Circle implements Shape {
  constructor(private radius: number) {}
  area() {
    return Math.PI * this.radius ** 2
  }
}

class Square implements Shape {
  constructor(private side: number) {}
  area() {
    return this.side ** 2
  }
}

const totalArea = (shapes: Shape[]) => shapes.reduce((sum, shape) => sum + shape.area(), 0)
```

**Signs of trouble:** long `if`/`else` or `switch` chains on a type tag, repeated in several places, that all need editing for each new type.

The first version is not automatically wrong. With a fixed set of types and a growing set of operations, a discriminated union checked by the compiler is the better fit. Pick the axis you expect to grow.

## Liskov Substitution Principle

If `S` is a subtype of `T`, code written against `T` must keep working when handed an `S`. This is about **behaviour**, not about whether it compiles. Barbara Liskov and Jeannette Wing formalised it as [behavioural subtyping](https://www.cs.cmu.edu/~wing/publications/LiskovWing94.pdf).

```typescript
class MailSender {
  send(to: string, body: string): void {
    // delivers one message to one recipient
  }
}

class ArchivingSender extends MailSender {
  override send(to: string, body: string): void {
    super.send(to, body)
    super.send("archive@example.com", body)
  }
}
```

`ArchivingSender` type-checks and works. It still breaks substitution: a caller who sends a password reset through a `MailSender` does not expect a copy to land somewhere else. The subtype added a side effect the base type never promised.

**Signs of trouble:**

- An override that throws "not implemented" or silently does nothing.
- An override that demands more than the base method, for example rejecting negative numbers when the base accepts any number.
- An override that promises less, for example returning `null` where the base always returned a value.
- Code that takes the base type and then checks `instanceof` to treat one subclass differently.

The usual fix is composition: an `ArchivingSender` that is its own type, used only where archiving is wanted.

## Interface Segregation Principle

> Clients should not be forced to depend upon methods that they do not use.

```typescript
// Bloated: every implementer must provide all of it
interface DataService {
  readData(): string
  validateData(data: string): boolean
  encode(data: string): string
  decode(data: string): string
  sendToExternalSystem(data: string): void
}

// Split by what callers actually need
interface DataReader {
  readData(): string
  validateData(data: string): boolean
}

interface DataCodec {
  encode(data: string): string
  decode(data: string): string
}

interface DataSender {
  sendToExternalSystem(data: string): void
}
```

A class can still implement all three. A function that only sends data now asks for a `DataSender`, and a test can fake it with one method.

**Signs of trouble:** wide interfaces with unrelated methods, implementations full of stubs, and test doubles that are mostly filler.

## Dependency Inversion Principle

> High-level modules should not depend on low-level modules; both should depend on abstractions. Abstractions should not depend on details; details should depend on abstractions.

The "inversion" is about who owns the interface. The high-level code declares what it needs, and the low-level code implements it.

```typescript
// Owned by the business logic
interface OrderStore {
  save(orderId: string): void
}

class Checkout {
  constructor(private store: OrderStore) {}

  place(orderId: string): void {
    this.store.save(orderId)
  }
}

// A detail that plugs in from outside
class InMemoryOrderStore implements OrderStore {
  readonly ids: string[] = []
  save(orderId: string): void {
    this.ids.push(orderId)
  }
}

const checkout = new Checkout(new InMemoryOrderStore())
```

```mermaid
flowchart LR
    C["Checkout<br/>(high level)"] -->|uses| I["OrderStore<br/>(abstraction)"]
    S["InMemoryOrderStore<br/>(detail)"] -->|implements| I
```

**Dependency injection** (passing dependencies in through a constructor or factory) is a common way to apply the principle, but it is not the same thing. Injecting a concrete class is still a dependency on a detail.

**Signs of trouble:** business logic full of `new SomeConcreteClient()`, or tests that need a real database or network to check a rule. Move object creation up towards the application's entry point and pass interfaces down. A framework can do the wiring, and plain constructor calls do it fine too.

## When not to bother

These are heuristics for code that changes. An interface with exactly one implementation, added "for later", costs a jump for every reader and may never pay it back. Apply a principle when you can name the change it protects against.

## References

- [SOLID](https://en.wikipedia.org/wiki/SOLID) (Wikipedia)
- Robert C. Martin: [The Single Responsibility Principle](https://blog.cleancoder.com/uncle-bob/2014/05/08/SingleReponsibilityPrinciple.html) and [The Open Closed Principle](https://blog.cleancoder.com/uncle-bob/2014/05/12/TheOpenClosedPrinciple.html)
- Barbara Liskov and Jeannette Wing, [A Behavioral Notion of Subtyping](https://www.cs.cmu.edu/~wing/publications/LiskovWing94.pdf)
- [Dependency inversion principle](https://en.wikipedia.org/wiki/Dependency_inversion_principle) (Wikipedia)
- [A checklist of SOLID violations](https://www.linkedin.com/feed/update/urn:li:activity:6938031422871916545/), a LinkedIn post
