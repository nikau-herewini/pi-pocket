/**
 * A conversation's folder on this machine, as people reach it through the app: which files a person may load or read,
 * the file viewer, the files for `@` mentions, Changes, its git branch, uploads, and new folders from the folder picker. The
 * operations people call directly check who may do them; `conversationPath` and `uploadDirectory` leave seeing the
 * conversation to their callers.
 */
import { randomUUID } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import {
    type Branches,
    branchesIn,
    gitDirOf,
    type Head,
    headOf,
    isRemoteBranch,
    localName,
    switchBranch,
    validBranchName,
} from "./branches.ts";
import {
    attachPiEdits,
    type Changes,
    diffOf,
    editFacts,
    type RepoChanges,
    repoChangesIn,
    revertFile,
} from "./changes.ts";
import { CLONE_TIMEOUT_MS, cloneRoot, cloneSource, remoteKey, validFolderName } from "./clone.ts";
import type { User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import type { ReadableFile, UploadContent } from "./upload-content.ts";
import { uploadDirectory } from "./upload-references.ts";
import { filePolicy, isPrivateManagedWorktreePath } from "./file-policy.ts";
import { FileLists, type FileListing, type FileView, viewFile } from "./files.ts";
import { git } from "./git.ts";
import { snippet } from "./projection.ts";
import { displayPath, expandHome } from "./paths.ts";
import type { ClientEntry } from "./projection.ts";

/** How many sessions' Pi edits are kept between looks at Changes (`#edits`). */
const EDITS_KEPT = 64;

export class Workspace {
    readonly #app: PocketApp;
    /** Clones under way, by folder, with the address each clones: two asks for one clone it once. */
    readonly #cloning = new Map<string, { key: string; done: Promise<string> }>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The files in each folder, for `@` mentions. */
    readonly #files = new FileLists();

    /** Refuse a local file or Git action for a session on a workspace URI. */
    requireLocal(id: ConversationId): void {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }
    }

    /**
     * The looks at what a conversation's folder changed that are under way, per reach (its folder only, or its
     * repository). Every tab that shows a session asks (the top bar's count), often together as Pi moves on; those that
     * ask while a look is under way share it, as each reads the new history for Pi's edits and runs git. One asked after
     * it ends looks again, so what it says is never older than the question.
     */
    readonly #changesUnderWay = new Map<string, Promise<Changes>>();

    /**
     * In-flight repository Git scans keyed strictly by `(cwd, onlyHere)` so concurrent sessions in the same folder
     * with the same visibility scope share one Git pass without sharing across permission boundaries or caching past
     * completion.
     */
    readonly #repoChangesUnderWay = new Map<string, Promise<RepoChanges | undefined>>();

    /**
     * What Changes needs of each session's history (`editFacts`) and the newest entry it read, for the sessions looked
     * at last: entries never change, so a look reads only those added since, not the whole history each time.
     */
    readonly #edits = new Map<ConversationId, { last: number; entries: ClientEntry[] }>();

    /**
     * Where each folder's repository keeps its files, for a minute: views ask on every update. A folder in none is
     * asked about again after a few seconds, so one Pi has just run `git init` in shows its branch soon.
     */
    readonly #gitDirs = new Map<string, { gitDir: string | undefined; at: number }>();

    #gitDir(cwd: string): string | undefined {
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            // View metadata has no local repository; explicit local Git actions stay guarded.
            return undefined;
        }

        const known = this.#gitDirs.get(cwd);

        if (
            known !== undefined &&
            Date.now() - known.at < (known.gitDir === undefined ? 5000 : 60_000)
        ) {
            return known.gitDir;
        }

        const gitDir = gitDirOf(cwd);

        this.#gitDirs.set(cwd, { gitDir, at: Date.now() });

        return gitDir;
    }

    /** Whether a folder is in a git repository. */
    inRepository(cwd: string): boolean {
        return this.#gitDir(cwd) !== undefined;
    }

    /** What a conversation's folder has checked out, for its view: its repository's HEAD file, read as it is now. */
    head(id: ConversationId): Head | undefined {
        const gitDir = this.#gitDir(this.#app.cwdOf(id));

        return gitDir === undefined ? undefined : headOf(gitDir);
    }

    /** The branches of a session's repository, for the branch sheet: for people who can steer, as Changes is. */
    async branches(id: ConversationId, user: User): Promise<Branches> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        const cwd = this.#app.cwdOf(id);

        if (this.#gitDir(cwd) === undefined) {
            throw new HttpError(404, "This session's folder is not in a git repository.");
        }

        return branchesIn(cwd).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
    }

    /**
     * Switch a session's folder to another branch: one there already, a new one from what is checked out (`create`),
     * or a new one following a remote branch (`track`). It changes the files under Pi, so as with moving the session to
     * another folder it takes the right to drive, someone not invited to one session only, and Pi not working; Pi is
     * told with its next message.
     */
    async switchBranch(
        id: ConversationId,
        user: User,
        request: { name?: unknown; create?: unknown; track?: unknown },
    ): Promise<{ branch: string }> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        await this.#app.requireDriver(id, user);

        const track = typeof request.track === "string" ? request.track : undefined;
        const name =
            typeof request.name === "string" ? request.name.trim() : track && localName(track);
        const cwd = this.#app.cwdOf(id);

        if (track !== undefined && !(await isRemoteBranch(cwd, track))) {
            throw new HttpError(400, `${track} is not a remote branch here.`);
        }

        if (!name || !(await validBranchName(cwd, name))) {
            throw new HttpError(400, `${name ? `“${name}”` : "That"} cannot be a branch name.`);
        }

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before switching branches.",
            );
        }

        const before = this.head(id);

        await switchBranch(cwd, {
            name,
            create: request.create === true,
            ...(track ? { track } : {}),
        }).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
        const from = before !== undefined && "branch" in before ? ` from ${before.branch}` : "";
        const what =
            request.create === true || track !== undefined
                ? `made the branch ${name}${track ? `, following ${track},` : ""} and switched to it${from}`
                : `switched the branch${from} to ${name}`;

        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);

        return { branch: name };
    }

    /** A folder to work in, as its whole path: a 404 when it is not there, so the folder picker can offer to make it. */
    checkDirectory(path: string): string {
        if (this.#app.workspaceScheme(path.trim()) !== undefined) {
            throw new HttpError(
                400,
                "Use the registered workspace resolver for remote workspace URIs.",
            );
        }

        const trimmed = path.trim();
        // On Windows, bare `D:` resolves to that drive's current folder rather than its root.
        const target =
            trimmed === ""
                ? "~"
                : process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed)
                  ? `${trimmed}\\`
                  : trimmed;
        const absolute = resolve(expandHome(target));
        let found;

        try {
            found = statSync(absolute);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "ENOTDIR") {
                throw new HttpError(400, `${absolute} is inside a file, not a folder.`);
            }

            if (code === "ELOOP") {
                throw new HttpError(400, `${absolute} is a link to nothing.`);
            }

            if (code !== "ENOENT") {
                throw new HttpError(400, `Could not open ${absolute}: ${describe(error)}`);
            }

            // Not there, unless it is a link to nowhere: that cannot be made a folder either.
            throw lstatSync(absolute, { throwIfNoEntry: false }) === undefined
                ? new HttpError(404, `${absolute} isn't there.`)
                : new HttpError(400, `${absolute} is a link to nothing.`);
        }

        if (!found.isDirectory()) {
            throw new HttpError(400, `${absolute} is a file, not a folder.`);
        }

        return absolute;
    }

    /**
     * Make a folder to start a session in or move one to, with any folders missing above it, for someone who may browse
     * folders (`/api/fs`): who can steer, and was not invited to one session. A folder already there is fine: it is the
     * one asked for. Returns its path.
     */
    makeFolder(user: User, path: string): string {
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        const written = path.trim();

        if (written === "" || written.includes("\0")) {
            throw new HttpError(400, "Name the folder to make.");
        }

        const expanded = expandHome(written);

        if (!isAbsolute(expanded)) {
            throw new HttpError(400, "Give the folder's whole path, from / or ~.");
        }

        const absolute = resolve(expanded);

        try {
            mkdirSync(absolute, { recursive: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            // A file in the way, or a link that leads nowhere (or in a loop): the path cannot be a folder.
            throw new HttpError(
                409,
                code === "EEXIST" || code === "ENOTDIR"
                    ? `${absolute} is a file, or inside one.`
                    : code === "ENOENT" || code === "ELOOP"
                      ? `${absolute} is a broken link, or inside one.`
                      : `Could not make ${absolute}: ${describe(error)}`,
            );
        }

        // Made, or a folder already: either way it must be a folder now.
        return this.checkDirectory(absolute);
    }

    /** The folder the folder picker clones repositories in. */
    get cloneDir(): string {
        return cloneRoot(this.#app.defaultCwd);
    }

    /**
     * Clone a repository into the clone folder, for someone who may browse folders, and return the clone's path. The
     * folder is named for the repository unless `name` says otherwise. A folder already there that is a clone of the
     * same repository is the answer as it is; any other is a 409. The clone is made in a hidden folder beside its place
     * and moved there once complete, so one cut off midway is never taken for one.
     */
    async cloneRepo(user: User, address: string, name?: string): Promise<string> {
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        const source = cloneSource(address);
        const folderName = name?.trim() || source.name;

        if (!validFolderName(folderName)) {
            throw new HttpError(
                400,
                folderName === ""
                    ? "Name the folder to clone into."
                    : `${folderName} cannot be a folder's name.`,
            );
        }

        const root = this.cloneDir;
        const target = join(root, folderName);

        if (user.role !== "owner" && isPrivateManagedWorktreePath(target, this.#app)) {
            throw new HttpError(403, "This folder is not available.");
        }

        const key = remoteKey(source.url);
        const under = this.#cloning.get(target);

        if (under !== undefined) {
            if (under.key !== key) {
                throw new HttpError(409, `Another repository is being cloned into ${target}.`);
            }

            return under.done;
        }

        if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
            if (await this.#isCloneOf(target, key)) {
                return target;
            }

            throw new HttpError(
                409,
                `${target} is already there and is not a clone of ${address.trim()}: name another folder.`,
            );
        }

        const done = this.#clone(root, source.url, folderName, target).finally(() =>
            this.#cloning.delete(target),
        );

        this.#cloning.set(target, { key, done });

        return done;
    }

    /** Whether a folder is the top of a clone whose `origin` is the repository with this key. */
    async #isCloneOf(folder: string, key: string): Promise<boolean> {
        try {
            if (!statSync(folder).isDirectory()) {
                return false;
            }

            const options = { safeReadOnly: true };
            const top = (await git(folder, ["rev-parse", "--show-toplevel"], options)).trim();

            if (realpathSync(top) !== realpathSync(folder)) {
                return false;
            }

            return remoteKey(await git(folder, ["remote", "get-url", "origin"], options)) === key;
        } catch {
            return false;
        }
    }

    async #clone(root: string, url: string, name: string, target: string): Promise<string> {
        mkdirSync(root, { recursive: true });
        this.#clearParts(root, name);
        const part = join(root, `.${name}.cloning-${randomUUID().slice(0, 8)}`);

        try {
            await git(root, ["-c", "protocol.ext.allow=never", "clone", "--", url, part], {
                timeoutMs: CLONE_TIMEOUT_MS,
                env: {
                    // Nobody is there to type a password: a private repository fails at once.
                    GIT_TERMINAL_PROMPT: "0",
                    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
                },
            });

            if (existsSync(target)) {
                throw new HttpError(409, `${target} appeared while cloning: name another folder.`);
            }

            renameSync(part, target);
            this.#app.log(`cloned ${url} into ${target}`);

            return target;
        } catch (error) {
            rmSync(part, { recursive: true, force: true });

            if (error instanceof HttpError) {
                throw error;
            }

            const said = describe(error).trim().split("\n").at(-1) ?? "";
            // What git says of a repository that is not there, or one it may not read, said as people would.
            const hidden =
                /could not read (Username|Password)|Repository not found|Permission denied|Authentication failed|does not appear to be a git repository|not found/i.test(
                    said,
                );

            throw new HttpError(
                502,
                hidden
                    ? `Could not clone ${url}: it is not there, or it is private and this machine has no sign-in for it. (${snippet(said, 200)})`
                    : `Could not clone ${url}: ${snippet(said, 300)}`,
            );
        }
    }

    /** Remove hidden clone folders a restart cut off, once older than a clone may take. */
    #clearParts(root: string, name: string): void {
        const prefix = `.${name}.cloning-`;
        const before = Date.now() - CLONE_TIMEOUT_MS;

        for (const entry of readdirSync(root)) {
            const part = join(root, entry);

            try {
                if (entry.startsWith(prefix) && statSync(part).mtimeMs < before) {
                    rmSync(part, { recursive: true, force: true });
                }
            } catch (error) {
                this.#app.log(`could not remove ${part}: ${describe(error)}`);
            }
        }
    }

    /** A path as a conversation means it: absolute, `~/…`, or relative to the conversation's working directory. */
    conversationPath(id: ConversationId, path: string): string {
        this.requireLocal(id);

        return resolve(this.#app.cwdOf(id), expandHome(path.trim()));
    }

    #policy(id: ConversationId, unrestrictedWorkspace: boolean) {
        const inherited = this.#app.sessionMeta(id)?.inheritedUploads;

        return filePolicy({
            dataDir: this.#app.dataDir,
            canonicalDataDir: this.#app.canonicalDataDir,
            managedStorage: this.#app.managedStorage,
            agentDir: getAgentDir(),
            cwd: this.#app.cwdOf(id),
            unrestrictedWorkspace,
            session: String(id),
            inherited,
            content: this.#app.sessionMeta(id)?.inheritedUploadContent,
            ancestors: new Set(
                (Array.isArray(inherited) && inherited.length > 0 ? this.#lineage(id) : []).map(
                    String,
                ),
            ),
        });
    }

    /** Can this source pass on a particular upload? No owner or workspace exception. The caller verifies issuance. */
    uploadGrant(
        id: ConversationId,
    ): (ref: string, issued?: UploadContent) => Promise<UploadContent | undefined> {
        return this.#app.sessionMeta(id) === undefined
            ? async () => undefined
            : this.#policy(id, false).grant;
    }

    #requestPolicy(user: User, id: ConversationId) {
        this.#app.requireSee(user, id);
        this.requireLocal(id);

        if (this.#app.sessionMeta(this.#app.rootOf(id)) === undefined) {
            throw new HttpError(404, "No such session");
        }

        return user.role === "owner" && user.sessions === undefined
            ? undefined
            : this.#policy(id, user.role === "guest" && user.sessions === undefined);
    }

    /** The same path boundary applies to previews, downloads, the viewer and file mentions. Routes check their roles. */
    conversationFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.#file(id, path, this.#requestPolicy(user, id));
    }

    #file(
        id: ConversationId,
        path: string,
        policy: ReturnType<typeof filePolicy> | undefined,
    ): ReadableFile {
        // A listing returns literal names, including spaces. Read the same name that was authorized and displayed.
        const file = resolve(this.#app.cwdOf(id), expandHome(path));
        const result = policy === undefined ? file : policy.file(file);

        if (result === undefined) {
            throw new HttpError(404, "Image not found");
        }

        return result;
    }

    readableFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.conversationFile(user, id, path);
    }

    /** This session and the sessions it was forked from, nearest first. */
    #lineage(id: ConversationId): ConversationId[] {
        const lineage = new Set([id]);

        // A removed session in between still links its fork to the sessions before it (`session-cleanup.ts`).
        for (let from = this.#app.forkedFrom(id); from !== undefined;) {
            const parent = from.id as unknown as ConversationId;

            if (
                !Number.isSafeInteger(parent) ||
                Number(parent) <= 0 ||
                lineage.has(parent) ||
                !this.#app.knownForkParent(parent)
            ) {
                return [id];
            }

            lineage.add(parent);
            from = this.#app.forkedFrom(parent);
        }

        return [...lineage];
    }

    /** File mentions prune inaccessible directories and count only visible files. */
    async fileList(id: ConversationId, user: User): Promise<FileListing> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);

        return this.#files.get(this.#app.cwdOf(id), this.#requestPolicy(user, id));
    }

    /**
     * A file or folder for the viewer, as a person who can steer may load it through the session (`conversationFile`):
     * its text, or that it is an image, a folder's entries, or binary.
     */
    async viewFile(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<{ path: string; display: string } & FileView> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.conversation(id);

        try {
            const policy = this.#requestPolicy(user, id);
            const file = this.#file(id, path, policy);
            const name = typeof file === "string" ? file : file.path;

            return {
                path: name,
                display: displayPath(name, this.#app.cwdOf(id)),
                ...(await viewFile(file, policy?.allow)),
            };
        } catch (error) {
            if (error instanceof HttpError && error.status !== 404) {
                throw error;
            }

            if (error instanceof HttpError || (error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new HttpError(404, `${path} is not there.`);
            }

            throw new HttpError(409, describe(error));
        }
    }

    /**
     * Undo the uncommitted changes to one file of a session's repository. It changes files under Pi, so it takes the
     * right to drive and waits until Pi is not working; Pi is told, with its next message.
     */
    async revertChange(id: ConversationId, user: User, path: string): Promise<void> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        await this.#app.requireDriver(id, user);

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before undoing a file.",
            );
        }

        const kind = await revertFile(this.#app.cwdOf(id), path, user.sessions !== undefined).catch(
            (error: unknown) => {
                throw new HttpError(409, describe(error));
            },
        );
        const what =
            kind === "new" || kind === "added"
                ? `deleted ${path}, which was new since the last commit`
                : `undid the uncommitted changes to ${path}`;

        this.#forgetChanges(id);
        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);
    }

    /** What changed in a session's folder: Pi's edits, and the uncommitted changes of its git repository. */
    async changes(id: ConversationId, user: User): Promise<Changes> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        // Someone invited to this session only sees the files in its folder, here as in `conversationFile`.
        const onlyHere = user.sessions !== undefined;
        const key = `${id}:${onlyHere}`;
        const underWay = this.#changesUnderWay.get(key);

        if (underWay !== undefined) {
            return underWay;
        }

        const cwd = this.#app.cwdOf(id);
        const pending = (async () => {
            const [snapshot, entries] = await Promise.all([
                this.#repoChanges(cwd, onlyHere),
                this.#editEntries(id),
            ]);

            return attachPiEdits(snapshot, cwd, entries);
        })().finally(() => {
            if (this.#changesUnderWay.get(key) === pending) {
                this.#changesUnderWay.delete(key);
            }
        });

        this.#changesUnderWay.set(key, pending);

        return pending;
    }

    #repoChanges(cwd: string, onlyHere: boolean): Promise<RepoChanges | undefined> {
        const key = `${cwd}\0${onlyHere}`;
        const underWay = this.#repoChangesUnderWay.get(key);

        if (underWay !== undefined) {
            return underWay;
        }

        let pending: Promise<RepoChanges | undefined> | undefined;

        const release = () => {
            if (pending !== undefined && this.#repoChangesUnderWay.get(key) === pending) {
                this.#repoChangesUnderWay.delete(key);
            }
        };

        // Close coalescing before HEAD/status reads so later requests never join a stale snapshot.
        pending = repoChangesIn(cwd, onlyHere, release).finally(release);
        this.#repoChangesUnderWay.set(key, pending);

        return pending;
    }

    /** A session's history as far as Changes reads it, oldest first, read from storage since the last look. */
    async #editEntries(id: ConversationId): Promise<ClientEntry[]> {
        const read = await this.#app.transcripts.entriesAfter(
            id,
            this.#edits.get(id)?.last ?? 0,
            false,
        );
        // Another look may have read some of them meanwhile: keep each entry once, in order.
        const known = this.#edits.get(id) ?? { last: 0, entries: [] };
        const added = read.entries.flatMap((entry) => {
            const facts = entry.id > known.last ? editFacts(entry) : undefined;

            return facts === undefined ? [] : [facts];
        });
        const next = {
            last: Math.max(known.last, read.last),
            entries: added.length === 0 ? known.entries : [...known.entries, ...added],
        };

        this.#edits.delete(id);
        this.#edits.set(id, next);

        if (this.#edits.size > EDITS_KEPT) {
            this.#edits.delete(this.#edits.keys().next().value!);
        }

        return next.entries;
    }

    /** Looks under way began before a file was undone: one asked from now on looks again. */
    #forgetChanges(id: ConversationId): void {
        this.#changesUnderWay.delete(`${id}:true`);
        this.#changesUnderWay.delete(`${id}:false`);
        this.#repoChangesUnderWay.clear();
    }

    /** The diff of one changed file in a session's repository. */
    async changeDiff(id: ConversationId, user: User, path: string): Promise<string> {
        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteer(user);

        try {
            return await diffOf(this.#app.cwdOf(id), path, user.sessions !== undefined);
        } catch (error) {
            throw new HttpError(404, describe(error));
        }
    }

    uploadDirectory(id: ConversationId): string {
        return uploadDirectory(this.#app, id);
    }
}
