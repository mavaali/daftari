# Can I promise a 30-day return?

A customer bought an Atlas device after the pilot. It’s day 21. Your agent
finds one line in the company vault.

> Atlas customers have 30 days to return a device.

Would you accept the return? Before you reply, check which orders the policy covers.

## Read what the team decided

In the fictional [Obsidian Desktop demo](../integrations/obsidian/README.md#try-the-multi-user-demo),
connect as Sam. Search for **Atlas** and open **Atlas returns**.
You can also follow the same evidence below without installing anything.

| Look here | What Sam sees |
| --- | --- |
| Company decision | Jo ratified the 30-day policy in `policy/returns.md`. |
| Dissent at ratification | Li wrote “Only the pilot included the longer return window.” |
| Current positions | Asha says the launch agreement includes 30 days. Li now says “Operations confirms 14 days for all orders after the pilot.” |
| Cited source | The pilot terms in `policy/terms.md` expired on April 1, 2025. |

Day 21 falls inside one window and outside the other. Jo’s decision is still
on file. Li’s later objection raises a question the expired pilot terms
cannot settle. **Check the launch agreement before promising a return.**

**What I’d tell the customer**

> I’m checking the terms that applied when you bought the device. I’ll confirm
> whether your return is covered before you ship it back.

**What I’d ask the team**

> Who has the launch agreement for orders placed after the pilot? Please
> point me to the return clause and its effective date.

## Propose a qualification

Disconnect, then sign in with Dev’s demo token and open **Atlas returns**.
Choose **Add position**. Set **Stance** to **Qualify**, **Confidence** to
**Medium** and **Basis** to **Inference**. Enter the following text.

> The pilot terms have expired. Please check the signed launch agreement
> before promising 30 days on later orders.

Choose **Preview**, then **Submit position**. Look for a pending proposal ID.

Reconnect as Sam and open the policy again. The pending proposal leaves
the published page unchanged. Approving the contribution lets readers see
what Dev said. Changing the company’s stance takes a separate decision.
Li’s original objection stays with the decision that Jo made.

## What if the source changed mid-draft?

The [separate replay](../integrations/obsidian/README.md#verify-from-the-repository-root)
changes the terms while an agent writes a brief. Run it in a checkout that
includes the Obsidian integration with development dependencies installed.

```sh
node_modules/.bin/tsx integrations/obsidian/replay.mts --check
```

In the output, find `observations` and compare the first three runs. The agent
read “Returns within 30 days.” Its brief still says “Promise 30 days.”

| When the terms changed to 14 days | Recorded input state |
| --- | --- |
| No change | `current` |
| Between the read and the save | `pending-broken` |
| After the save | `pending-broken` |

A shared `run_id` connects the read to the write. Daftari flags the change and
leaves the brief intact. Reopen the terms and review the promise. A read
record alone doesn’t say which clause the writer relied on.

[Try the team demo](../integrations/obsidian/README.md#try-the-multi-user-demo) ·
[Review another disagreement in Berlin](https://daftari.dev/berlin.html)
