---
name: browser-use
description: "Control a real browser through the Browser Use CLI for web automation, testing, screenshots, and data extraction."
homepage: https://github.com/browser-use/browser-use
metadata:
  {
    "openclaw":
      {
        "emoji": "🌐",
        "requires": { "bins": ["browser-use"] },
        "install":
          [
            {
              "id": "uv-tool",
              "kind": "uv",
              "package": "browser-use",
              "bins": ["browser-use"],
              "label": "Install Browser Use CLI (uv tool)",
            },
          ],
      },
  }
---

# Browser Use CLI

Use `browser-use` when the task needs a live browser: navigating websites, testing web apps, filling forms, extracting page data, or taking screenshots. The CLI is powered by Browser Harness and runs Python snippets with browser helpers already imported.

## Quick Check

```bash
browser-use --help
browser-use --doctor
```

If `browser-use` is missing, install it:

```bash
uv tool install browser-use
```

## Run Browser Code

Use a heredoc in bash, zsh, Git Bash, or WSL:

```bash
browser-use <<'PY'
new_tab("https://example.com")
print(page_info())
PY
```

In PowerShell, pipe a here-string:

```powershell
@'
new_tab("https://example.com")
print(page_info())
'@ | browser-use
```

## Local Browser

The default local flow attaches to the user's running Chrome or Chromium through CDP. If the CLI cannot connect, run:

```bash
browser-use --doctor
```

If Chrome asks whether to allow remote debugging, ask the user to approve it, then retry the same `browser-use` command.

## Cloud Browsers

For headless servers, parallel subagents, or isolated browser work, use Browser Use cloud. Authenticate once:

```bash
browser-use auth login
```

If the user gives you an API key for a noninteractive shell, prefer an environment variable:

```bash
export BROWSER_USE_API_KEY=bu_...
browser-use auth status
```

Start a named cloud browser and keep using that same name:

```bash
browser-use <<'PY'
start_remote_daemon("work")
PY

BU_NAME=work browser-use <<'PY'
new_tab("https://example.com")
print(page_info())
PY
```

When the task is done and a cloud browser is still running, ask whether to close it. If yes:

```bash
BU_NAME=work browser-use <<'PY'
stop_remote_daemon("work")
PY
```

## Workflow

- First inspect with `capture_screenshot()` or `page_info()`.
- Prefer screenshot -> coordinate click -> screenshot again for uncertain UI.
- Use `new_tab(url)` for first navigation.
- After navigation, call `wait_for_load()`.
- Use `js(...)` for DOM inspection or extraction when coordinates are the wrong tool.
- Stop and ask for passwords, MFA, consent, or ambiguous account choices.
- Ask before leaving cloud browsers running.
