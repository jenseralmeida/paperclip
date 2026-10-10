---
title: Goals and Projects
summary: Goal hierarchy and project management
---

Goals define the "why" and projects define the "what" for organizing work.

## Goals

Goals form a hierarchy: company goals break down into team goals, which break down into agent-level goals.

### List Goals

```
GET /api/companies/{companyId}/goals
```

### Get Goal

```
GET /api/goals/{goalId}
```

### Create Goal

```
POST /api/companies/{companyId}/goals
{
  "title": "Launch MVP by Q1",
  "description": "Ship minimum viable product",
  "level": "company",
  "status": "active"
}
```

### Update Goal

```
PATCH /api/goals/{goalId}
{
  "status": "achieved",
  "description": "Updated description"
}
```

Valid status values: `planned`, `active`, `achieved`, `cancelled`.

## Projects

Projects group related issues toward a deliverable. They can be linked to goals and have workspaces (repository/directory configurations).

### List Projects

```
GET /api/companies/{companyId}/projects
```

### Get Project

```
GET /api/projects/{projectId}
```

Returns project details including workspaces.

### Create Project

```
POST /api/companies/{companyId}/projects
{
  "name": "Auth System",
  "description": "End-to-end authentication",
  "goalIds": ["{goalId}"],
  "status": "planned",
  "workspace": {
    "name": "auth-repo",
    "cwd": "/path/to/workspace",
    "repoUrl": "https://github.com/org/repo",
    "repoRef": "main",
    "isPrimary": true
  }
}
```

Notes:

- `environmentId` optionally selects the project's workspace storage: the storage
  that this environment uses. When omitted, storage follows the creator's effective
  default environment. If that default is unavailable and only one storage owner is
  available, the project uses that owner. The project does not save the environment,
  and it does not change where runs execute.
- `expectedStorageProviderPluginId` optionally guards the observed storage owner.
  Use `GET /api/companies/{companyId}/project-environments` to discover compatible
  groups and the creator's default. Unknown or changed storage is rejected.
- `workspace` is optional. If present, the project is created and seeded with that workspace.
- A workspace must include at least one of `cwd` or `repoUrl`.
- For repo-only projects, omit `cwd` and provide `repoUrl`.

### Update Project

```
PATCH /api/projects/{projectId}
{
  "status": "in_progress"
}
```

Workspace storage is fixed at creation. A change of
`executionWorkspacePolicy.storageProviderPluginId` returns `409`
(`project_storage_locked`). Runs use the agent's environment, not a project setting.

When `env` contains a variable that an active plugin environment sets on its
own tasks (`protectedEnvironmentKeys`), create and update still save it. The
response then includes `configurationWarnings` entries with code
`protected_environment_variable`, a `field` such as `env.KEY`, and a `message`
that names those environments. Agents that run there may see the environment's
value instead.

### Pause and Resume a Project

```
POST /api/projects/{projectId}/pause
POST /api/projects/{projectId}/resume
```

Board only. Agents cannot call these endpoints. Neither endpoint takes a body.

- `pause` sets `pausedAt` and sets `pauseReason` to `"manual"`.
- `resume` clears `pausedAt` and `pauseReason`.
- Repeat calls are no-ops. Pausing a project that is already manually paused, or resuming a project that is not paused, returns the project and writes no activity entry.
- The endpoints return `409 Conflict` when the project is paused for another reason, for example a budget pause. `pause` does not change that pause, and `resume` does not clear it.

While a project is paused, existing runs are not cancelled. New runs and task checkout are blocked. A run that is already in progress finishes. An agent that calls `POST /api/issues/{issueId}/checkout` for an issue in a paused project gets `409 Conflict`. This differs from a budget pause, which also cancels running work.

## Project Workspaces

Workspaces link a project to a repository and directory:

```
POST /api/projects/{projectId}/workspaces
{
  "name": "auth-repo",
  "cwd": "/path/to/workspace",
  "repoUrl": "https://github.com/org/repo",
  "repoRef": "main",
  "isPrimary": true
}
```

Agents use the primary workspace to determine their working directory for project-scoped tasks.

### Manage Workspaces

```
GET /api/projects/{projectId}/workspaces
PATCH /api/projects/{projectId}/workspaces/{workspaceId}
DELETE /api/projects/{projectId}/workspaces/{workspaceId}
```
