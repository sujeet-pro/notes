---
title: "DSA: String Problems"
description: "Classic string problems with the idea behind each, TypeScript solutions and complexity analysis: anagrams, palindromes, sliding window and bracket matching."
date: 2022-06-10
lastVerified: 2027-01-02
tags: ["computer-science", "algorithms"]
---
# DSA: String Problems

Six string problems, built from a handful of tools: a canonical key, a character count, two pointers, a sliding window and a stack. Each links to the full statement.

| Problem | Tool | Time | Extra space |
| :--- | :--- | :--- | :--- |
| [Group Anagrams](#group-anagrams) | Canonical key | `O(n * m)` | `O(n * m)` |
| [Longest Palindromic Substring](#longest-palindromic-substring) | Expand from centre | `O(n^2)` | `O(1)` |
| [Longest Substring Without Repeating Characters](#longest-substring-without-repeating-characters) | Sliding window | `O(n)` | `O(1)` |
| [Valid Anagram](#valid-anagram) | Character count | `O(n)` | `O(1)` |
| [Valid Palindrome](#valid-palindrome) | Two pointers | `O(n)` | `O(1)` without regex |
| [Valid Parentheses](#valid-parentheses) | Stack | `O(n)` | `O(n)` |

## Group Anagrams

[LeetCode #49](https://leetcode.com/problems/group-anagrams/). Group the words that are rearrangements of each other, in any order. The input is lowercase English.

Anagrams differ only in letter order, so reduce each word to a key that ignores order and group by that key. The only design decision is the key. Below, `n` is the number of words and `m` the longest word length.

### Sorted word as key

`O(n * m log m)` time. Short and hard to get wrong.

```typescript
function groupAnagrams(strs: string[]): string[][] {
    const groups = new Map<string, string[]>()
    strs.forEach((word) => { // O(n)
        const key = word.split("").sort().join("") // O(m log m)
        groups.has(key) ? groups.get(key)!.push(word) : groups.set(key, [word])
    })
    return Array.from(groups.values())
}
```

### Letter counts as key

Counting is `O(m)` per word, so `O(n * m)` overall. The key has at most 26 fields.

```typescript
function countKey(word: string): string { // O(m)
    const counts = new Array(26).fill(0)
    for(let i = 0; i < word.length; i+=1) {
        counts[word.charCodeAt(i) - 97] += 1 // 97 is "a"
    }
    return counts.join() // the separators keep 1,11 distinct from 11,1
}

function groupAnagrams(strs: string[]): string[][] {
    const groups = new Map<string, string[]>()
    for(const word of strs) { // O(n)
        const key = countKey(word)
        const group = groups.get(key)
        if(group) group.push(word)
        else groups.set(key, [word])
    }
    return Array.from(groups.values())
}
```

For short words the sort is often just as fast in practice. Reach for counts when words are long.

## Longest Palindromic Substring

[LeetCode #5](https://leetcode.com/problems/longest-palindromic-substring/). Return the longest substring that reads the same both ways. Any one of the longest is accepted.

A palindrome mirrors around its centre, so try every centre and grow outwards while the two ends match. A centre is either a character (odd length) or the gap between two characters (even length).

`O(n^2)` time, `O(1)` space. Manacher's algorithm does it in `O(n)`, but with lengths capped at 1000 it is more than the problem asks for.

```typescript
function longestPalindrome(s: string): string {
    let si = 0
    let ml = 1
    function expandAroundMiddle(l: number, r: number) {
        for(;l >= 0 && r < s.length && s[l] === s[r]; l-=1, r+=1 ){
            const cl = r - l + 1
            if(ml < cl) {
                ml = cl
                si = l
            }
        }
    }

    for(let i = 0; i < s.length; i+=1) {
        expandAroundMiddle(i, i+1) // Even-length palindromes
        expandAroundMiddle(i-1, i+1) // Odd-length palindromes
    }
    return s.substring(si, si+ml)
}
```

## Longest Substring Without Repeating Characters

[LeetCode #3](https://leetcode.com/problems/longest-substring-without-repeating-characters/). Find the length of the longest run of characters with no repeats. Substring means contiguous: skipping characters is not allowed.

Slide a window over the string and remember where each character was last seen. When the incoming character already sits inside the window, jump the start to just past its previous position. A window that shrank this way cannot be a new maximum, so the length is only checked in the other branch.

`O(n)` time, `O(1)` space: the input is ASCII, so there are at most 128 entries.

```typescript
function lengthOfLongestSubstring(str: string): number {
    let maxLength = 0
    let windowStartIdx = 0
    const charLastIdxCache = new Array(128)
    for(let windowEndIdx = 0; windowEndIdx < str.length; windowEndIdx += 1) {
        const cacheKey = str.charCodeAt(windowEndIdx)
        if(charLastIdxCache[cacheKey] >= windowStartIdx) {
            windowStartIdx = charLastIdxCache[cacheKey] + 1
        } else {
            maxLength = Math.max(maxLength, windowEndIdx - windowStartIdx + 1)
        }
        charLastIdxCache[cacheKey] = windowEndIdx
    }
    return maxLength
}
```

## Valid Anagram

[LeetCode #242](https://leetcode.com/problems/valid-anagram/). Is `t` a rearrangement of `s`?

Different lengths can never match. Otherwise count the characters of `s` up and those of `t` down; `t` must never ask for a character that has run out. `O(n)` time, `O(1)` space for 26 lowercase letters.

```typescript
function isAnagram(s: string, t: string): boolean {
    if(s.length !== t.length) return false
    const charCountMap: Record<string, number> = {}
    for(let char of s) {
        charCountMap[char] = (charCountMap[char] + 1) || 1
    }
    for(let char of t) {
        if(!charCountMap[char]) return false
        charCountMap[char] -= 1
    }
    return true
}
```

The follow-up asks about Unicode. `for...of` already walks code points rather than UTF-16 units, so emoji survive. The trap is that the same visible character can be encoded in more than one way, for example a precomposed `é` versus `e` plus a combining accent. Call `normalize()` on both strings first. Space then grows with the alphabet in use.

## Valid Palindrome

[LeetCode #125](https://leetcode.com/problems/valid-palindrome/). Ignoring case and everything that is not a letter or digit, does the string read the same backwards? An empty result counts as a palindrome.

### Clean, then compare

Easy to read, but it builds a second string.

```typescript
function isPalindrome(s: string): boolean {
  s = s.toLowerCase();
  s = s.replace(/[^a-z0-9]/g, "");
  for (let i = 0; i < Math.floor(s.length / 2); i++) {
    if (s[i] !== s[s.length - i - 1]) return false;
  }
  return true;
}
```

### Two pointers over a lookup table

No regex and no copy. The input is printable ASCII, so a 128-slot table can map both cases of a letter to one code and leave everything else empty. Walk in from both ends and skip the empty ones.

```typescript
function generateCache() {
    const cache = new Array(128) // Everything is undefined.
    for(let i = 0; i <= 9; i+=1) {
        cache[i + 48] = i + 48
    }
    for(let i = 0; i < 26; i+=1) {
        cache[i + 65] = i + 97
        cache[i + 97] = i + 97
    }
    return cache
}
const cache = generateCache()

function isPalindrome(s: string): boolean {
    let start = 0
    let end = s.length - 1
    while(start < end) {
        if(!cache[s.charCodeAt(start)]) {
            start += 1
            continue
        }
        if(!cache[s.charCodeAt(end)]) {
            end -= 1
            continue
        }
        if(cache[s.charCodeAt(start)] === cache[s.charCodeAt(end)]) {
            start += 1
            end -= 1
        } else {
            return false
        }
    }

    return true
}
```

## Valid Parentheses

[LeetCode #20](https://leetcode.com/problems/valid-parentheses/). The string holds only `()[]{}`. Every opening bracket must be closed by the same kind, in the right order.

The last bracket opened must be the first one closed, which is what a stack does. Two cheap exits: an odd length can never be valid, and neither can a stack holding more brackets than there are characters left to close them.

Both versions are `O(n)` in time and space.

### With a lookup map

```typescript
function isValid(s: string): boolean {
    if(s.length % 2) return false // If it's odd, it's invalid
    const stack: string[] = []
    const map: Record<string, string> = {'(': ')','{': '}','[': ']'}
    for(let i = 0; i < s.length; i+=1) {
        const char = s[i]
        if(map[char]) {
            stack.push(char)
        } else {
            if(map[stack.pop()!] !== char) return false
        }
    }
    return stack.length === 0
}
```

### With direct comparisons and the early bound check

```typescript
function isValid(s: string): boolean {
    if(s.length % 2) return false // If it's odd, it's invalid
    const stack: string[] = []
    const N = s.length
    for(let i = 0; i < N && stack.length <= N -i; i+=1) {
        const char = s[i]
        if(char === '(' || char === '{' || char === '[') {
            stack.push(char)
        } else {
            const openingBracket = stack.pop()
            if(openingBracket === undefined) return false
            if(
                (openingBracket === '(' && char === ')') ||
                (openingBracket === '{' && char === '}') ||
                (openingBracket === '[' && char === ']')
            ) {continue}
            return false
        }
    }
    return stack.length === 0
}
```
