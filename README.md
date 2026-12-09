# Code commit

A DSH code workbench for searching, reviewing, and committing code across
every Git and SVN working copy in a workspace.

## What it does

- Scans the selected workspace and lists all Git and SVN working copies,
  including nested repositories.
- Opens on a file search home: search file names first, then switch to content
  search across all repositories. Click a result to open it in a line-aware
  viewer.
- Workspace and repository-scope selectors are custom searchable dropdowns,
  filtered by name or path instead of long native lists.
- In the viewer, Ctrl+click an identifier to jump to its class, method, or
  field definition. The current repository is searched first, then the rest
  of the workspace.
- Shows changed, staged, untracked, deleted, and conflicted files, plus the
  branch, upstream, and ahead/behind counters.
- Ignores junk files with a click: Git writes `.gitignore` rules, SVN writes
  `svn:ignore`, and tracked files can be untracked while keeping the local
  copy.
- Commits only the files you select. Git pushes with upstream setup on the
  first push; SVN commits directly to the server.
- Opens merge conflicts in a side-by-side resolver. Every conflict block can
  keep the current side, the incoming side, both, or custom text. The whole
  file can also be taken from one side when Git cannot parse text markers.
- Optionally asks the model selected in DSH for a complete resolved file,
  shows the suggestion, and applies it only after you confirm.

## Install

Install the bundle from **Plugins > Add plugin** and choose the package
directory. The plugin is a normal DSH bundle; no build step is required.

After installation, open **Plugins**, enable **Code commit**, then click the
Git-branch icon in the left sidebar.

## Requirements

- Git must be installed and available on `PATH` for Git repositories.
- Subversion must be installed and available on `PATH` for SVN working
  copies. If SVN is missing, Git repositories still work and SVN rows explain
  why they cannot be read.
- Commits and pushes use the Git/SVN identity and credentials already
  configured on the host. The plugin never asks for or stores credentials.

## Notes and limits

- The plugin runs `git` and `svn` locally. It does not contact GitHub, GitLab,
  or any SVN server except through those clients.
- AI conflict resolution sends the conflicted file content and its conflict
  blocks to the model selected in DSH. It is only called when you press
  **AI 帮我解决**.
- Committing and pushing are explicit actions. The plugin never commits or
  pushes in the background.
- The workspace list comes from DSH's workspace registry; the plugin refuses
  paths outside those workspaces.

## Agent tool

The Host registers a `codecommit` tool with actions `scan`, `status`, `diff`,
`commit`, `push`, `conflicts`, `resolve`, `search`, `readfile`, `definition`,
and `ignore`. It uses the same service as the panel, so chat and UI produce the
same results.

## Development

```bash
npm test
npm run check
```

The package is plain ESM; there is no bundler. `client.js` is a DSH client
module that registers a sidebar entry and a keyed main panel.

## Release notes

- [1.3.0](docs/releases/1.3.0.md)
- [1.2.0](docs/releases/1.2.0.md)
- [1.1.0](docs/releases/1.1.0.md)
- [1.0.2](docs/releases/1.0.2.md)
- [1.0.1](docs/releases/1.0.1.md)
- [1.0.0](docs/releases/1.0.0.md)
