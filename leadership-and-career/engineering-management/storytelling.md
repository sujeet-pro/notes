---
title: Storytelling Notes
description: "A four-step way to tell a story inside a conversation or talk: build rapport, transition in, become an actor, transition out, with transition lines and a worked example."
date: 2023-01-09
lastVerified: 2027-01-02
tags: ["leadership-and-career", "engineering-management"]
---

# Storytelling Notes

A story told well carries a point further than a bullet list, in a design review as much as over lunch. Four steps:

1. **Rapport**
2. **Transition statement** to enter
3. **Become an actor**
4. **Transition statement** to exit

```mermaid
flowchart LR
  R[Rapport] --> E[Transition in] --> A[Become an actor] --> X[Transition out] --> P[Back to the point]
```

## Why bother

When one person tells a story and another follows it, their brain activity lines up, and that coupling breaks down when the listener does not understand. An [fMRI study of speakers and listeners](https://pmc.ncbi.nlm.nih.gov/articles/PMC2922522/) also found that stronger coupling went with better comprehension. Paul Zak's research, summarised in [Why Your Brain Loves Good Storytelling](https://hbr.org/2014/10/why-your-brain-loves-good-storytelling), adds that a story has to hold attention with tension before it moves anyone to act.

## 1. Rapport

Earn a little attention first. Look at people, not the slides. Start from something you share: the meeting you all sat through, the bug you all know. A story dropped on a room that is not yet listening sounds like a detour.

## 2. Transition in

Signal that a story is coming, so nobody wonders why you changed the subject. A short, casual line is enough:

- "This reminds me of a time…"
- "By the way…"
- "You know, this is a bit like…"

## 3. Become an actor

Stop reporting and re-enact. Use what people said, not a summary of it. Let your voice and pace change with the moment.

| Reporting | Acting |
| :--- | :--- |
| "The deployment failed and the team was worried." | "It's 6:40. Someone types, 'Is checkout down for anyone else?' Nobody answers." |

A simple shape keeps it short:

1. **Scene:** when, where, who.
2. **Tension:** what was at stake, and what went wrong.
3. **Turn:** the decision or discovery.
4. **Result:** what changed.

Two minutes is plenty for most work stories.

## 4. Transition out

Close the story and hand the room back to the topic:

- "…which brings me back to what we were talking about."
- "…right, and where were we?"
- "…let's start, shall we?"

Then say the point once. If it needs three sentences of explanation, the story was the wrong one.

## A worked example

Made up, for a discussion about adding a feature flag to a risky change:

> *(Rapport)* We've all had a release where "it's a small change" turned out to be optimistic.
>
> *(Enter)* This reminds me of one.
>
> *(Act)* Friday, late afternoon. A two-line change to price rounding. Twenty minutes later support asks, "Why is everything one cent off?" I open the rollback runbook and step one says "rebuild the previous version". Forty minutes. We sit and watch the build bar.
>
> *(Exit)* Which brings me back to this change: I'd like it behind a flag.

## Things to watch

- Tell what happened. An embellished story that gets checked costs more trust than it earned.
- Do not make a colleague the villain. Change or drop details that identify people.
- Cut the setup. Most stories start two scenes too early.

## References

- Stephens, Silbert and Hasson, [Speaker–listener neural coupling underlies successful communication](https://pmc.ncbi.nlm.nih.gov/articles/PMC2922522/), PNAS, 2010
- Paul J. Zak, [Why Your Brain Loves Good Storytelling](https://hbr.org/2014/10/why-your-brain-loves-good-storytelling), Harvard Business Review, 2014
