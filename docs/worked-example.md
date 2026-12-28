# What should we budget for Helios?

A billing unit is easy to look up. A forecast needs evidence about the
workload. Follow one saved answer across three writes, then inspect what a
new agent can actually recover.

Start with the [practice vault](getting-started.md#1-create-a-practice-vault)
and a connected MCP client with the practice `admin` role. Use a fresh
`pricing/helios-forecast.md` path. The figures below are fictional observations
supplied for this exercise. They are **not** in the starter vault.

| When | New evidence | Defensible conclusion |
| --- | --- | --- |
| Before the exercise | Helios charges compute credits at tier-specific rates. | We know the unit. |
| First run | Four weekly readings of 10, 10, 10 and 90 credits. | This run used 120 credits. One week accounts for 75%. |
| Repeat run | Four weekly readings of 10, 10, 10 and 30 credits. | This run used 60. The two totals differ by a factor of two. |
| Review | A human checks both sums and the wording. | Publish the observed range. Leave next month's bill open. |

## Before writing, read the source

Ask your agent to check `pricing/helios-consumption-pricing.md` and look for
existing forecasts. If an earlier exercise already created the target file,
read it first or use a fresh practice vault. A write at the same path updates
the existing document.

```jsonc
// vault_read
{ "path": "pricing/helios-consumption-pricing.md" }
```

The **Questions Raised** section asks how predictable spending is for spiky
workloads. There is no rate table or usage history in the note.

## Write 1. Save the first observation

Ask the agent to save the readings alongside the calculation. This gives the
next reader something to check even after the conversation disappears.

```jsonc
// vault_write
{
  "path": "pricing/helios-forecast.md",
  "agent": "agent:planner",
  "frontmatter": {
    "title": "Helios forecast evidence",
    "domain": "accumulation",
    "collection": "pricing",
    "status": "draft",
    "confidence": "low",
    "created": "2026-05-17",
    "provenance": "synthesized",
    "sources": ["pricing/helios-consumption-pricing.md"],
    "questions_raised": ["Will the spike repeat?"],
    "ttl_days": 45
  },
  "body": "# Helios forecast evidence\n\n[Pricing model](helios-consumption-pricing.md)\n\nPractice trace A, supplied by the planner. Weekly credits were 10, 10, 10 and 90. Total 120 credits. The last week accounted for 75% of usage.\n\nOne run cannot tell us whether this spike will repeat.\n"
}
```

Check for `action: create` and `status: draft`. The source link explains
the unit. The inline trace explains the total. Keeping those claims separate
prevents the pricing document from becoming a citation for invented usage.

## Write 2. Revise the answer

Start a fresh conversation and ask the agent to read the draft. Give it the
second four-week trace. What still holds from the first run?

```jsonc
// vault_read
{ "path": "pricing/helios-forecast.md" }
```

Keep trace A in the body. The second run covers a different period, so
both observations can be true. The new finding is how much the spike varies.

```jsonc
// vault_write
{
  "path": "pricing/helios-forecast.md",
  "agent": "agent:reviewer",
  "frontmatter": {
    "title": "Helios forecast evidence",
    "domain": "accumulation",
    "collection": "pricing",
    "status": "draft",
    "confidence": "medium",
    "created": "2026-05-17",
    "provenance": "synthesized",
    "sources": ["pricing/helios-consumption-pricing.md"],
    "questions_answered": ["What did the two runs consume?"],
    "questions_raised": ["Which usage pattern will repeat next month?", "Which rates apply?"],
    "ttl_days": 45
  },
  "body": "# Helios forecast evidence\n\n[Pricing model](helios-consumption-pricing.md)\n\nPractice trace A, supplied by the planner. Weekly credits were 10, 10, 10 and 90. Total 120 credits. The last week accounted for 75% of usage.\n\nPractice trace B, supplied by the reviewer. Weekly credits were 10, 10, 10 and 30. Total 60 credits.\n\nWe observed 60 to 120 credits per four-week run. The first three weeks matched. All 60 credits of variation came from week four. We still need a workload plan and tier rates to forecast next month's bill.\n"
}
```

Look for `action: update`. Both traces are still in the file. The
`confidence` change applies to the narrower claim about the observations.
In a shared vault, pass the latest read's `version` as `base_version` on
an update so a concurrent edit prompts a fresh read.

## Write 3. Promote the finding

Verify the arithmetic and the source link. The observed interval is useful for
planning. It is neither a guaranteed bound nor a dollar estimate. Once you
approve that distinction, promote the draft.

```jsonc
// vault_promote
{ "path": "pricing/helios-forecast.md", "agent": "agent:reviewer" }
```

The status changes from `draft` to `canonical`. The confidence remains
`medium`. Promotion records a judgment about the note. It cannot fill in a
missing price.

## The fourth read

In a new conversation ask this.

> What should we budget for Helios? Show the two measurements and the
> missing inputs. Which document did you use, and who revised it?

```jsonc
// vault_read
{ "path": "pricing/helios-forecast.md" }
```

```jsonc
// vault_provenance
{ "filePath": "pricing/helios-forecast.md" }
```

A useful answer cites the file, reports 60 and 120 credits over equal
four-week periods, and asks for the workload plan and tier rates. The history
should contain `create`, `update` and `promote`. The two `agent` values label
the exercises. Both calls still run as the connected principal, `me`.

If the reports had described the **same** run with incompatible totals,
averaging them would conceal the problem. [Try that decision in Berlin
Bureau](../examples/berlin-bureau/README.md), or [review a tension in your
own vault](curation-workflow.md#3-resolve-tensions).
