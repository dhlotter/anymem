# Subjects made in session

Status: approved 2026-12-08, built on branch `subjects-in-session`, not released. Written the same day, after the first day of 2.4.0 live.

## The problem

The Worker makes subjects by itself. The capture extractor names a thing and the Worker proposes it, and the nightly clustering groups memories that share a tag or a project. Both guess, and the guesses fill the queue. Before 2.4.0 the store held 25 proposals at once, 12 of them common words such as answer, read and push. The cap of 25 then blocked every real proposal. Removing the first word rule fixed that one source, but the Worker still decides what a subject is.

The guesses also split things that belong together. The 10 Google Play Console memories became a subject called play, when every one of them names MessageMirror. A person would put them in messagemirror.

## What changes

1. **You decide what a subject is.** Subjects are few and broad, and you make them. The Worker never proposes one.
2. **Grouping happens in your session.** You ask your agent to group your memories. It reads them, proposes which belong to which subject and which new subjects to make, and you say yes or no in chat. Then it makes the subjects and links. The judgment is done by the model you already run, not a model on the Worker.
3. **The Worker links new memories to the subjects you have.** It keeps the two rules it uses today, with no model: a subject's name or alias in the text, and 3 of the 5 nearest memories already in one subject. That is what keeps a subject full between grouping runs.

## The parts

### 1. A switch for proposals, off by default

`SUBJECTS_AUTO` today turns on four things together: linking on write, proposals from hints, nightly clustering and briefs (with `SUBJECTS_BRIEFS`). A new Worker setting `SUBJECTS_PROPOSE` splits proposals out.

| Setting | Does |
|---|---|
| `SUBJECTS_AUTO` | links each new memory to the subjects you have, and the backfill route links old ones |
| `SUBJECTS_PROPOSE` (new, default off) | proposals from hints, nightly clustering, and `SUBJECTS_AUTO_ACCEPT`, which needs it on |
| `SUBJECTS_BRIEFS` | the nightly briefs, unchanged |

With it off, `afterSubjects` still links and never calls the proposal step, and `clusterStep` returns skipped. The capture hook keeps sending hints. The Worker ignores them, so turning the switch back on needs no client change.

The nightly step that retires a project, area or topic with fewer than 3 members after 60 days runs only with `SUBJECTS_PROPOSE` on. A subject you made stays until you retire it.

Upgrading changes behaviour for a store that has `SUBJECTS_AUTO` on today: it stops getting proposals. The changelog says so, and setting `SUBJECTS_PROPOSE=on` brings them back.

### 2. The grouping step in the skill

A new section of the anymem skill, run when you ask ("group my memories", "anymem group"). It runs in pages, so a store of 3,000 memories does not have to fit in one context.

1. **Read the subjects.** `subject.py list` gives the active ones with their aliases and member counts.
2. **Read memories with no subject.** A new command, `subject.py unlinked`, prints one line per memory with no live `about` link: the id, the name, the description and the tags, 200 lines a page, newest first. `--days N` limits it to recent ones for later runs. This needs one Worker read route, `GET /admin/subjects/unlinked`, admin token only, since a device that cannot see private subjects must not learn which memories have none.
3. **Propose in chat.** For each page the agent writes a numbered list:
   1. Add these memories to an existing subject, with the names.
   2. Make a new subject, with kind, name, aliases and the members.
   3. Fold a subject into another (play into messagemirror). Its members and aliases move to the target, and it is retired. Its name is not made an alias, because a short name such as play would link every memory that says it; add it with `alias` when it is specific.
   4. Leave the rest. Most memories are not about a subject, and that is fine.
4. **You answer** with the numbers to do, as with any other list.
5. **Apply.** `subject.py add`, `alias` and `kind` exist. Two new commands do the rest:
   - `subject.py link SLUG ID...` links many memories to one subject, one `POST /link` call each, as a person's link.
   - `subject.py fold FROM INTO` moves the members and the aliases, and retires FROM, as one `POST /subject/fold` the Worker runs in one batch.
6. **Finish with the backfill.** `scripts/subjects-replay.mjs --apply` links older memories that name the new aliases, so a new subject fills from the whole store, not only from what the agent read.

The links the agent makes are person links, not system links. The privacy rule is the same as for any link: a memory linked to a private subject stays hidden from a closed device, unless it also has a link to a shared subject. Linking to a private subject sheds the system's links to shared subjects, but a shared link a person made stays, so grouping is not a privacy control on its own. Check a memory's links (`links.py ID`) before relying on it.

### 3. No nesting

A subject does not hold other subjects. Where two belong together, fold one into the other. A parent and child structure would need its own recall, privacy and UI rules, and folding gives the same result.

### 4. The Subjects screen hides retired subjects

The Status filter starts at "everything but retired", so the screen shows active, stale and any waiting subjects. Retired stays one choice away. Turning proposals off stops new ones, but proposals already waiting stay in the count and the list until each is accepted or dismissed.

## What stays the same

1. Recall offers subject cards as it does now.
2. Briefs are still built at night by a Workers AI model. Moving them into the session is a separate decision, after this has run for a while.
3. Accept and dismiss stay, for any proposal made while `SUBJECTS_PROPOSE` was on.
4. The word subject stays in the API, the tags and the docs. A screen label can change later.

## Build and check

One release, after the 2.4.0 soak, together with the held redactor fix.

1. Worker: the switch, the retire gate, `GET /admin/subjects/unlinked`, the screen default. Tests: with the switch off a hint proposes nothing, clustering is skipped, a name still links, the retire step skips. With it on, today's tests pass unchanged.
2. Client: `subject.py unlinked`, `link` and `fold`, and the skill section, plus tests for each command.
3. Doctor: the subjects line says `proposals off` or `proposals on`.
4. Live, after deploy: the doctor shows `proposals off`, the next nightly run proposes nothing, and a first grouping run with you folds play into messagemirror and fills the subjects you choose.

## Decided

1. **The doctor nudges.** An info line such as "140 memories have no subject since your last grouping run", where the last run is the newest subject link a person made. No hook prompts you. Approved 2026-12-08.
2. **Retiring runs only while proposals are on.** With `SUBJECTS_PROPOSE` off the nightly step retires nothing, so the subjects you made stay until you retire them. Approved 2026-12-08.

## Open

1. **Briefs in session too?** The same reasoning, the thinking in your own model, applies to briefs. Left for later.
