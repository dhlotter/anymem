"""`subject.py list | show SLUG | add KIND SLUG NAME | set SLUG FIELD VALUE | kind SLUG KIND | alias SLUG NAME | scope SLUG shared|private | retire SLUG | accept SLUG | dismiss SLUG | unlinked | link SLUG ID... | fold FROM INTO`:
the things memories are about (a person, a pet, a car, a project) and the short brief that describes each one. Make or change one only
when the person asks. The Worker writes the card memory, never write one by hand.
The person makes subjects, usually in a grouping run in a session (unlinked, then link and fold, see the skill). The Worker links new
memories to them by itself. Only with SUBJECTS_PROPOSE on does it propose subjects too (status proposed), and with SUBJECTS_AUTO_ACCEPT on
as well it accepts a named person, pet, asset, product or project itself. Otherwise only the person decides: accept and dismiss are theirs
to run, never the agent's."""
from __future__ import annotations

import re
import shlex
import sys
from pathlib import Path
from urllib.parse import urlencode

from hm import api, private, shapes, skill

COMMAND = "subject"
HELP = "list, show, add and change subjects (a person, a pet, an asset, a product, a project, an area, a topic)"

KINDS = ("person", "pet", "asset", "product", "project", "area", "topic")
STATUSES = ("proposed", "active", "stale", "retired")
SLUG = re.compile(r"[a-z0-9]+(-[a-z0-9]+)*")  # the Worker's rule, 2 to 40 characters


def register(parser):
    sub = parser.add_subparsers(dest="subject_action", metavar="ACTION", required=True)
    ls = sub.add_parser("list", help="every subject: slug, kind, status, scope, members, name")
    ls.add_argument("--kind", choices=KINDS)
    ls.add_argument("--status", choices=STATUSES, help="only subjects with this status, proposed ones are waiting for the person's click")
    show = sub.add_parser("show", help="one subject: its fields, brief and members")
    show.add_argument("slug", metavar="SLUG")
    add = sub.add_parser("add", help="make a subject, active at once")
    add.add_argument("kind", metavar="KIND", choices=KINDS, help="one of " + ", ".join(KINDS))
    add.add_argument("slug", metavar="SLUG", help="lowercase letters and digits with single dashes, 2 to 40 characters")
    add.add_argument("name", metavar="NAME", help="the display name, up to 80 characters")
    text = add.add_mutually_exclusive_group()
    text.add_argument("--brief", help="the brief, a few sentences")
    text.add_argument("--brief-file", metavar="PATH", help="read the brief from a file, or - for standard input")
    setf = sub.add_parser("set", help="set one field, an empty VALUE removes it")
    setf.add_argument("slug", metavar="SLUG")
    setf.add_argument("field", metavar="FIELD")
    setf.add_argument("value", metavar="VALUE")
    kind = sub.add_parser("kind", help="change what kind of thing the subject is, such as project to product")
    kind.add_argument("slug", metavar="SLUG")
    kind.add_argument("kind", metavar="KIND", choices=KINDS, help="one of " + ", ".join(KINDS))
    alias = sub.add_parser("alias", help="add another name the subject goes by")
    alias.add_argument("slug", metavar="SLUG")
    alias.add_argument("name", metavar="NAME")
    scope = sub.add_parser("scope", help="shared, or private to the devices allowed to see private subjects (admin or browser login)")
    scope.add_argument("slug", metavar="SLUG")
    scope.add_argument("scope", metavar="SCOPE", choices=("shared", "private"))
    retire = sub.add_parser("retire", help="mark a subject retired, nothing is deleted")
    retire.add_argument("slug", metavar="SLUG")
    accept = sub.add_parser("accept", help="the person's click: make a proposed subject active (never run by the agent)")
    accept.add_argument("slug", metavar="SLUG")
    dismiss = sub.add_parser("dismiss", help="the person's click: turn a proposed subject down, its slug stays taken (never run by the agent)")
    dismiss.add_argument("slug", metavar="SLUG")
    unl = sub.add_parser("unlinked", help="memories with no subject in use, newest first, a page at a time, for a grouping run (admin token)")
    unl.add_argument("--days", type=int, help="only memories from the last N days, default all")
    unl.add_argument("--limit", type=int, default=200, help="memories in a page, at most 500, default 200")
    unl.add_argument("--cursor", help="the next page, as the last line of the one before gave it")
    unl.add_argument("--count", action="store_true", help="only the counts, no memories")
    lnk = sub.add_parser("link", help="link memories to a subject as the person's own links")
    lnk.add_argument("slug", metavar="SLUG")
    lnk.add_argument("ids", metavar="ID", nargs="+", help="memory ids, or the first 8 characters of one, as unlinked or show print them")
    fold = sub.add_parser("fold", help="move a subject's members and aliases into another one and retire it (admin token)")
    fold.add_argument("source", metavar="FROM")
    fold.add_argument("target", metavar="INTO")


def _one_line(text) -> str:
    return skill.clean(" ".join(str(text).split()))


def _refuse(message: str) -> int:
    print(f"anymem: {message}", file=sys.stderr)
    return 2


def _screened(text: str, what: str) -> "int | None":
    """None when text may go, else the exit code after saying why: a secret is never sent."""
    secrets = skill.secret_kinds(text)
    return _refuse(f"not saved, the {what} looks like it holds a secret ({', '.join(secrets)}). Remove it and run again.") if secrets else None


MAX_ALIASES = 20  # the Worker's cap on a subject's aliases (worker/subjects/store.js)


def _get(slug: str) -> dict:
    return api.request("GET", "/subject?" + urlencode({"slug": slug}), timeout=30).get("subject") or {}


def _update(slug: str, **changes) -> dict:
    return api.request("POST", "/subject/update", {"slug": slug, **changes}, timeout=30).get("subject") or {}


def _list(ns) -> int:
    query = {k: v for k, v in (("kind", ns.kind), ("status", ns.status)) if v}
    rows = shapes.subjects(api.request("GET", "/subjects" + ("?" + urlencode(query) if query else ""), timeout=30))
    if not rows:
        print("no subjects")
        return 0
    for r in rows:
        print(f"{_one_line(r.get('slug'))}  {_one_line(r.get('kind'))}  {_one_line(r.get('status'))}  {_one_line(r.get('scope'))}  {int(r.get('member_count') or 0)} members  {_one_line(r.get('name') or '')}")
    skill.note_ids([r["id"] for r in rows if r.get("id")])
    return 0


def _show(ns) -> int:
    s = _get(ns.slug)
    print(f"{_one_line(s.get('slug'))}  {_one_line(s.get('kind'))}  {_one_line(s.get('status'))}  {_one_line(s.get('scope'))}  {_one_line(s.get('name') or '')}")
    print(f"id: {_one_line(s.get('id'))}")
    if s.get("aliases"):
        print("aliases: " + ", ".join(_one_line(a) for a in s["aliases"]))
    for key, field in sorted((s.get("fields") or {}).items()):
        print(f"{_one_line(key)}: {_one_line(field.get('value') if isinstance(field, dict) else field)}")
    print("brief:")
    print(skill.clean(str(s.get("brief") or "").strip()) or "(none)")
    members = s.get("members") or []
    print(f"members ({int(s.get('member_count') or len(members))}):")
    for m in members:
        print(f"{_one_line(m.get('id'))}  {_one_line(m.get('name') or '(unnamed)')}")
    skill.note_ids([s.get("id")] + [m.get("id") for m in members if m.get("id")])
    return 0


def _add(ns) -> int:
    if len(ns.slug) < 2 or len(ns.slug) > 40 or not SLUG.fullmatch(ns.slug):
        return _refuse("the slug is 2 to 40 characters: lowercase letters and digits with single dashes between them.")
    if not 1 <= len(ns.name.strip()) <= 80:
        return _refuse("the name is 1 to 80 characters.")
    brief = ""
    if ns.brief_file:
        brief = sys.stdin.read() if ns.brief_file == "-" else Path(ns.brief_file).read_text(encoding="utf-8")
    brief = private.strip(ns.brief or brief).strip()
    refused = _screened(ns.name + "\n" + brief, "name or brief")
    if refused:
        return refused
    body = {"slug": ns.slug, "kind": ns.kind, "name": ns.name.strip()}
    if brief:
        body["brief"] = brief
    s = api.request("POST", "/subject", body, timeout=60).get("subject") or {}
    skill.note_ids([s.get("id")])
    print(f"added {_one_line(s.get('slug') or ns.slug)}  {_one_line(s.get('id'))}")
    return 0


def _set(ns) -> int:
    value = ns.value.strip()
    refused = _screened(value, "value") if value else None
    if refused:
        return refused
    _update(ns.slug, fields={ns.field: value or None})
    print(f"set {ns.field}" if value else f"removed {ns.field}")
    return 0


def _alias(ns) -> int:
    name = " ".join(ns.name.lower().split())
    if not name:
        return _refuse("the alias is empty.")
    have = [str(a) for a in _get(ns.slug).get("aliases") or []]
    if name in have:
        print(f"{name} is already an alias")
        return 0
    _update(ns.slug, aliases=have + [name])  # the Worker replaces the list, so the old names go back with the new one
    print(f"added alias {name}")
    return 0


def _kind(ns) -> int:
    try:
        _update(ns.slug, kind=ns.kind)
    except api.ApiError as err:
        # A Worker from before 2.4.0 does not know kind and answers that nothing was sent.
        if "Send at least one of" in err.message and "kind" not in err.message:
            raise api.ApiError(err.status, "This Worker cannot change a kind yet. Redeploy it with setup.py, then run this again.", err.body) from err
        raise
    print(f"{ns.slug} is now {'an' if ns.kind[0] in 'aeiou' else 'a'} {ns.kind}")
    return 0


def _scope(ns) -> int:
    _update(ns.slug, scope=ns.scope)
    print(f"{ns.slug} is now {ns.scope}")
    return 0


def _retire(ns) -> int:
    _update(ns.slug, status="retired")
    print(f"retired {ns.slug}")
    return 0


def _decide(ns, action: str, past: str) -> int:
    s = api.request("POST", "/subject/" + action, {"slug": ns.slug}, timeout=30).get("subject") or {}
    skill.note_ids([s.get("id")])
    print(f"{past} {_one_line(s.get('slug') or ns.slug)}")
    return 0


def _accept(ns) -> int:
    return _decide(ns, "accept", "accepted")


def _dismiss(ns) -> int:
    return _decide(ns, "dismiss", "dismissed")


# Tags the system writes on its own. They say nothing about what a memory is about, so a grouping run does not need them.
SYSTEM_TAGS = ("auto-capture", "duplicate-candidate", "capsule", "subject")
SYSTEM_TAG_PREFIXES = ("captured-by:", "session:", "subject:", "subject-kind:", "subject-source:")


def _tags(tags) -> str:
    keep = [str(t) for t in tags or [] if str(t) not in SYSTEM_TAGS and not str(t).startswith(SYSTEM_TAG_PREFIXES)]
    return ("  #" + " #".join(_one_line(t) for t in keep)) if keep else ""


def _unlinked(ns) -> int:
    query = {"limit": 1 if ns.count else ns.limit}
    if ns.days:
        query["days"] = ns.days
    if ns.cursor:
        query["cursor"] = ns.cursor
    page = api.request("GET", "/admin/subjects/unlinked?" + urlencode(query), timeout=60)
    since = page.get("since_group")
    after = f", {int(since.get('count') or 0)} of them since the last grouping run" if since else ", and no grouping run yet"
    if not ns.count:
        for m in page.get("memories") or []:
            desc = _one_line(m.get("description") or "")
            print(f"{skill.clean(m.get('id'))}  {_one_line(m.get('name') or '(unnamed)')}  {desc[:160]}{_tags(m.get('tags'))}")
        skill.note_ids([m.get("id") for m in page.get("memories") or [] if m.get("id")])
    # Only the first page carries the counts, a later one says null.
    if page.get("count") is not None:
        print(f"{int(page['count'])} memories have no subject{after}.")
    if page.get("next_cursor") and not ns.count:
        print(f"next page: --cursor {shlex.quote(skill.clean(page['next_cursor']))}")
    return 0


def _link_all(card: str, ids, scope: "str | None" = None) -> "tuple[int, int, list]":
    """Link each memory to the card. With scope (fold) the ids are the server's own, sent as they are, never read as a prefix a
    short imported id could share with another memory, and each link holds only while the card still has that scope."""
    made, had, failed = 0, 0, []
    for mid in ids:
        try:
            body = {"source_id": mid if scope else skill.resolve(mid), "target_id": card, "type": "about"}
            if scope:
                body["target_scope"] = scope
            created = api.request("POST", "/link", body, timeout=30).get("created")
        except api.ApiError as err:
            failed.append(f"{mid} ({err.message})")
            continue
        except api.NetworkError:
            # The link may or may not have been made. Linking again is safe, so the id goes on the list to run again.
            failed.append(f"{mid} (no answer, run it again)")
            continue
        made, had = (made + 1, had) if created else (made, had + 1)
    return made, had, failed


def _report(slug: str, made: int, had: int, failed: list) -> int:
    print(f"linked {made} to {slug}" + (f", {had} already were" if had else ""))
    for f in failed:
        print(f"not linked: {f}", file=sys.stderr)
    return 1 if failed else 0


IN_USE = ("active", "stale")


def _in_use(subject: dict, slug: str) -> "str | None":
    """Why a subject cannot take or give members, or None. A proposal or a retired subject is not in use: its members would count as
    unlinked again, and a proposal's evidence links would turn into the person's own links without the private check accept runs."""
    if not subject.get("id"):
        return f"no subject {slug}."
    if subject.get("status") not in IN_USE:
        return f"{slug} is {subject.get('status')}, not in use. Accept or bring it back first."
    return None


def _link(ns) -> int:
    subject = _get(ns.slug)
    why = _in_use(subject, ns.slug)
    if why:
        return _refuse(why)
    return _report(ns.slug, *_link_all(subject["id"], ns.ids))


def _fold(ns) -> int:
    if ns.source == ns.target:
        return _refuse("FROM and INTO are the same subject.")
    src, dst = _get(ns.source), _get(ns.target)
    why = _in_use(src, ns.source) or _in_use(dst, ns.target)
    if why:
        return _refuse(why)
    # A shared subject that took in a private one's members would show them to every device.
    if src.get("scope") != dst.get("scope"):
        return _refuse(f"{ns.source} is {src.get('scope')} and {ns.target} is {dst.get('scope')}. Make their scopes match first.")
    members = [m["id"] for m in src.get("members") or [] if m.get("id")]
    # ponytail: GET /subject lists at most 200 members, so a bigger subject is refused, not moved in part. A paged member route lifts this.
    if int(src.get("member_count") or 0) > len(members):
        return _refuse(f"{ns.source} has {src.get('member_count')} members and only {len(members)} can be read at once, so it cannot be folded whole.")
    have = [str(a) for a in dst.get("aliases") or []]
    # The aliases move. The name and slug do not, because a short name such as play would link every memory that says it.
    new = [a for a in (str(x) for x in src.get("aliases") or []) if a not in have]
    if len(have) + len(new) > MAX_ALIASES:
        return _refuse(f"{ns.target} would have {len(have) + len(new)} aliases and a subject takes at most {MAX_ALIASES}. Remove some first.")
    code = _report(ns.target, *_link_all(dst["id"], members, scope=dst.get("scope")))
    if code:
        return _refuse(f"{ns.source} was not retired, because some members did not move. Run fold again.")
    if new:
        _update(ns.target, aliases=have + new)
    _update(ns.source, status="retired")
    print(f"retired {ns.source}" + (f", aliases moved: {', '.join(new)}" if new else "") + f". Its name {_one_line(src.get('name') or ns.source)} was not made an alias, add it with alias if it is specific enough.")
    return 0


def run(ns):
    return {"list": _list, "show": _show, "add": _add, "set": _set, "alias": _alias, "kind": _kind, "scope": _scope, "retire": _retire, "accept": _accept, "dismiss": _dismiss, "unlinked": _unlinked, "link": _link, "fold": _fold}[ns.subject_action](ns)
