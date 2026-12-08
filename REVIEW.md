# Code review guidance (anymem)

Guidance for automated PR review, read by Kilo and by the local review before a push. Prefer fewer, high confidence findings over
speculative ones, and rate each one by what it does to the owner's data and privacy, not by how clever the path to it is.

## What this repository is

1. **One owner per install.** The Worker is a memory store that one person deploys on their own Cloudflare account. There are no
   tenants. The principals are the admin token and a browser login (both the owner), and device tokens (the owner's machines and
   agents). Inside an install there are two boundaries. A device token may be kept from private subjects (`allow_private` false), and no device
   token may use the admin routes, the admin only origins or the reserved capsule and canonical tags.
2. **The privacy rule.** A memory linked to a private subject is hidden from a closed device unless it also has a link to a shared
   subject in use. A link to a proposal (waiting, or dismissed with its card still pending) does not count, and a proposal's card is
   itself hidden from a closed device (`subjects/private.js`). Every path that writes a link, a subject card, a subject's scope or a
   memory's tags must keep that rule.
3. **D1 semantics.** A `db.batch` runs as one transaction, all or nothing. An UPDATE's right hand side sees the old row. A guard that
   sets a NOT NULL column to NULL when the row moved on (`CASE WHEN ... THEN ... ELSE NULL END`) is a deliberate compare and set: the
   batch fails and the caller gets 409 `stale_update`. Functions documented "Never throws" swallow a failure or return a reason on purpose; still flag one whose caller needs to know.
4. **CI runs on every PR:** the Worker suite (`node --test`), the client suite on Python 3.9 and 3.13, and the package checks, which
   include a scan of the shipped files for secrets and private names. Gitleaks scans every branch push. Do not report formatting or
   style. Do not ask for a test where the changed logic already has one; do flag a test that would still pass with the code it
   guards removed.
5. **`ponytail:` comments** mark an accepted shortcut and name its ceiling. Flag one only when the change crosses that ceiling.

## How to rate

**CRITICAL**
1. A closed device can read a private memory, card or brief, or a device token can make a write it is refused elsewhere.
2. Data loss or corruption: a memory, version, link or subject row lost, or written in a way the code did not intend, or a restore
   that drops what the backup held. A heuristic link the code meant to make, which a person can reject, is not corruption.
3. An auth or scope check missing on a route.

**WARNING**
1. Wrong behaviour on a path one ordinary request or one cron run takes.
2. A value the code emits that it cannot read back (a cursor, an id, a slug), or a broken contract between two files.
3. A documented claim about privacy, restore or a route's reply that the code contradicts.

**SUGGESTION**
1. A race that needs two of the owner's own requests (admin token or browser) at the same moment, unless the result breaks the privacy
   rule or loses data. Then it is a WARNING or CRITICAL by the lists above.
2. A nightly or backfill step that makes a wrong call it repeats or corrects on its next run, such as a group dropped for one night.
3. A count, cost or wording drift, a stale comment, a missing edge case test.

## Always check

1. **Read then write.** When code reads state and writes later, ask what another request can change in between, and whether the write
   rechecks it inside the same batch. Rate the result by the lists above.
2. **Round trips.** Anything emitted and later parsed (a cursor, a resume hint, an id inside a key, a slug) must parse back for every
   value the store accepts, including imported ids.
3. **Partial failure.** A multi step operation (a paged walk, a restore, a proposal and its evidence) that stops halfway must leave the
   store consistent and tell the caller how to go on.
4. **The privacy rule** on every writer of links, cards, scope and tags, including imports, backfills, undo and the nightly steps.
