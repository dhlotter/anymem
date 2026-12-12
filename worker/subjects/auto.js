// The switches for what the system does to subjects on its own. SUBJECTS and SUBJECTS_AUTO must both be on for anything, so a Worker
// that has subjects off does nothing here whatever SUBJECTS_AUTO says. Making subjects (proposals, clustering, auto accept, retiring) has
// its own switch, SUBJECTS_PROPOSE, off by default, so the person makes subjects and the system only links to them. Writing briefs has
// another, SUBJECTS_BRIEFS: a brief is a model's reading of free text, so it is less certain than a link and the person turns it on separately.

/** True when the system may link memories to subjects by itself, and build briefs with SUBJECTS_BRIEFS. @param {{SUBJECTS?: string, SUBJECTS_AUTO?: string}} env */
export const autoOn = (env) => env?.SUBJECTS_AUTO === "on" && env?.SUBJECTS === "on";

/**
 * True when the system may also make subjects: a proposal from an extractor hint, the nightly clustering, and the retirement of a small
 * subject it made. Off by default, so the person makes subjects (in a session, see docs/subjects.md) and the system only links to them.
 * @param {{SUBJECTS?: string, SUBJECTS_AUTO?: string, SUBJECTS_PROPOSE?: string}} env
 */
export const proposeOn = (env) => autoOn(env) && env?.SUBJECTS_PROPOSE === "on";

/**
 * True when a named thing the extractor hinted at (a person, pet, asset, product or project) becomes an active subject by itself once
 * enough memories name it, with no click. A topic or an area, and every group the nightly clustering finds, still waits for one.
 * @param {{SUBJECTS?: string, SUBJECTS_AUTO?: string, SUBJECTS_PROPOSE?: string, SUBJECTS_AUTO_ACCEPT?: string}} env
 */
export const autoAcceptOn = (env) => proposeOn(env) && env?.SUBJECTS_AUTO_ACCEPT === "on";

/** True when the nightly step may also write briefs. All three flags must be on. @param {{SUBJECTS?: string, SUBJECTS_AUTO?: string, SUBJECTS_BRIEFS?: string}} env */
export const briefsOn = (env) => autoOn(env) && env?.SUBJECTS_BRIEFS === "on";
