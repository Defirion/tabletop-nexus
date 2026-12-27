# Putting a game update live

**Status:** The process for every game in the library, for people and agents alike. Each game's `AGENTS.md` points here.

**The rule:** what is live is the pushed `main` of the game's repository, installed by the installation's one update command. Nothing else puts a version on the server.

## Steps

1. **Finish.** The game's own checks pass (its `AGENTS.md` names them), and the change is merged into `main`.
2. **Ask.** The owner has said that this version may go live. Finishing a change, or an OK to push, is not that yes.
3. **Push `main`** to GitHub.
4. **Look.** Compare what your PC, GitHub and the server have. If another game also waits for an update, leave it alone unless it was asked for.
5. **Is somebody playing?** An update refuses while its game is running, and stopping a game ends the tables in play. Look at the game's page for open tables. If there are any you did not open yourself, ask the owner before stopping. Stop the game on the host page.
6. **Update** the games that were asked for, by name. Don't start them meanwhile.
7. **Check.** Press **Refresh library** on the host page, start the game, open it as a player would and look at what changed. The comparison of step 4 now says the server is up to date. If the game was running before, leave it running.
8. **Say it.** Tell the owner what is live, the commit before it, and what you did not check.

**It went wrong?** Install the commit that was live before. The update command prints it. Then fix the cause in `main`; the next update goes forward again.

**Only trying something,** for example on a real phone? Push it as a branch and install that branch by name. Afterwards install `main` again, or tell the owner that the branch is still on the server.

## Never

- Copy files to the server, or edit them there. The next update throws them away.
- Push a commit from a PC straight into the server's clone. GitHub then doesn't know what is live, and a normal update silently replaces it.
- Write your own update script. If the command lacks something, change the command.
- Skip the running-game check with `--force` to save time. It is for a Nexus that cannot answer.

## The update command

The server part is [`deploy/update-game.sh`](../deploy/README.md#update-a-game). It checks the manifest first, refuses while the game runs, and installs inside the Nexus image.

An installation that is managed from another PC wraps it in one command that can compare, update, install a given version, and add a new game. That command belongs to the installation, not to this repository, because it knows the server's address and keys. The game's `AGENTS.md` says where it is. Without one, run `update-game.sh` on the server with `--ref <commit>` and the pushed commit of `main`.

## A new game

Same process, with "add" instead of "update" in step 6. Beforehand, `npm run games:check -- <game folder>` passes, and the game's `AGENTS.md` has the section below.

```markdown
## Putting an update live

Follow `docs/RELEASING-GAMES.md` of tabletop-nexus. Only the pushed `main` goes live, only after the owner's yes, and only with this command:
`<the installation's update command> update <folder>`
```

This page is about games. Updating Nexus itself is described in [`deploy/README.md`](../deploy/README.md).
