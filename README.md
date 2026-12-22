# Antigravity Models (ACP)

Use your Google Antigravity plan's models in GitHub Copilot Chat, and in [Lodestar](https://marketplace.visualstudio.com/items?itemName=DenizhanDaklr.lodestar) in any VS Code-based editor, Antigravity IDE included. Requests go through Google's official Antigravity ACP server, the one Zed and JetBrains install from the [ACP registry](https://agentclientprotocol.com/get-started/registry), running unmodified on your machine. You sign in on Google's own page and the server keeps the tokens.

> Also from the same developer: [Lodestar](https://marketplace.visualstudio.com/items?itemName=DenizhanDaklr.lodestar) walks you through how code works, explains anything you hover, and reviews your changes on any model in VS Code, including this extension's. 3 free runs included, then $5 one-time.

1. Pick an Antigravity model in the Copilot Chat model picker. The first time, the extension downloads the server (about 120 MB; on Windows, where Google doesn't compress it, about 330 MB) and asks you to sign in with Google.
2. Next to the model, pick the thinking effort and the permissions. VS Code's new "Copilot" chats don't show the permissions there: run **Chat: Manage Language Models**, right-click the model and pick them under **Permissions**.

Models, effort levels and context windows all come from the server. Copilot keeps its own agent, tools, approvals and diffs; Gemini is the model behind them.

## In Antigravity IDE and other editors

Editors without Copilot (Antigravity IDE, VSCodium and others) still get the models: other extensions can use them through VS Code's language model API. In Lodestar, run **Lodestar: Use Antigravity Models**; it installs this extension if needed and opens Google's sign-in. Install it there from Open VSX.

## Permissions

These decide what happens with Antigravity's own built-in tools; Copilot's tools always go through Copilot.

- **Copilot Tools** (default): of its own tools, Antigravity keeps only web search and reading files, so changes show up as Copilot edits.
- **Ask**: it asks before each of its own edits and commands.
- **Auto Edit**: its file edits run without asking; commands still ask.
- **YOLO**: everything runs without asking, anywhere on your machine.

In every mode but YOLO it also asks before it reads a file outside your workspace and the system's temporary folder.

## What it adds to the server

Measured with server 1.6.2:

| | The server on its own | With this extension |
|---|---|---|
| New chat | waits about half a second for a new session | a session is ready ahead of time |
| Finished chats | each keeps its ~120 MB process | the process is stopped, and the chat resumes from disk |
| A tool that runs for over 3 minutes | is cut off | can take as long as it needs |
| A message over 190 KB | loses its end, with your question in it | keeps its start and end; the model can read the rest from a file |
| More tools than it has room for | the largest go missing without a word | the model can call all of them |
| VS Code in the background | everything keeps running | stops after 15 min, back on focus |

Chats go on where they left off after a reload. The extension is a single small file with no runtime dependencies.

## When Google updates the server

Google releases new servers often, and some change how they work. So the extension only installs one that has passed its tests: every day they run with the newest server in a real VS Code on Windows, Linux and macOS, and once all of them pass, that server is the one everybody gets. If a server doesn't start on your machine, the one before it runs instead.

## A message to Google

Thank you for publishing an official ACP server: it's what makes integrations like this one possible. And thank you for what it has learned since: it starts in under a second, closes finished sessions, exits with its client and reports the context window right away, so most of our workarounds are gone. What would still help every ACP client is to hear about it when a message is cut (at 192,000 bytes) or a tool is left out because the definitions don't fit (at about 60,000 characters).

## Your account

This is for your own account and your own work. Google's [Antigravity terms](https://antigravity.google/terms) don't allow third-party software that reuses its credentials; this extension runs Google's official binaries unmodified, with sign-in kept inside them, which a Google moderator has said is supported for a single user. Don't run it as a shared service.

## Development

```sh
npm install
npm run compile   # type check + esbuild bundle
npm run lint      # includes a complexity cap of 8
npx -y knip       # unused files, exports and dependencies
npm run package   # builds the .vsix
npm test          # the packaged extension in a real VS Code, on Google's real server; needs no account
npm run newest    # makes Google's newest server the one the extension installs, for the tests to try
```

The tests put a stand-in in the place of the Gemini API, and one in the place of Copilot Chat. On Linux without a display, run `xvfb-run -a npm test`.

Unofficial, not affiliated with Google. Antigravity and Gemini are trademarks of Google LLC.
