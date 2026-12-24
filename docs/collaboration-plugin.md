# Agent Collaboration Plugin

`builtin.collaboration` is the local coordination bus for every Agent connected to Personal Agent.

It provides:

- Agent registration and presence.
- Workflow stages with an explicit current owner.
- Agent to Agent messages.
- Worker submission.
- Reviewer approval or rejection.
- Automatic handoff after approval.
- Rejection handback to the previous worker with review feedback.
- Persisted workflow and event history.

## Workflow state machine

```text
worker active
  -> submitted
  -> reviewer active
  -> approved
  -> next stage active
```

When the reviewer rejects the work:

```text
reviewer active
  -> rejected
  -> previous worker active
```

Only the current stage can be changed. The service checks the stage owner when an Agent identity is supplied, so an Agent cannot submit work on behalf of another stage owner.

## Shared workspace dispatch queue

Each approved automatic stage joins the queue in enqueue order. At most one stage
per workflow can run. Only read-only Codex stages may overlap in a workspace.
An earlier waiting writer blocks later readers. A busy read-only Agent may be
skipped to allow another available Agent to run. These limits apply to automatic
collaboration stages, not direct plugin tasks, inbox clients or unrelated processes.
HTTP Agent and JSONL/process interfaces do not enforce read-only workspaces, so they
are conservatively scheduled as writers, including when a stage is labelled reviewer.

`GET /collaboration/scheduler` returns `running`, `queued`, `verification` and `limits`.
POST a partial limits object to the same route, e.g.
`{"global":3,"workspace":2,"perAgent":1,"leaseSeconds":60}`. Counts must be integers
1–32; the scheduler renews at one third of the lease (10–3600 seconds). Changes apply
to new claims. The scheduler heartbeat measures ownership, not model progress.

The server binds its port before reconciling work. A queued stage must pass
approval checks again. Expired or changed plans return to `waiting_approval`.
The owner, dispatch ID and lease expiry fence late results. A lost lease or
uncertain cancellation of a writer blocks its workspace until the user checks
the external process and outputs. `GET /collaboration/recovery` previews actions.
`POST /collaboration/workflows/{id}/verify` with `{"stopped":true,"dispatchId":"..."}`
releases the hold; `/retry` separately requests a new approval. It never kills
an unknown writer. An HTTP disconnect does not prove that a remote job stopped.

## Checkpoints and review

Workflow creation and stage submissions accept an optional `requestId` (1–128
letters, digits, dots, colons, underscores or dashes). Repeating the same request
returns current state without advancing twice; conflicting reuse fails. Repeat
attempts require `revision` from a fresh read. Pass the handoff's `artifactId`
(`stage.handoff.artifact.id`) when reviewing. The decision records the output
version, reviewer and timestamp. Three review rejections stop automatic rework;
technical retries are counted separately.

`GET /collaboration/workflows/{id}/events?after=42` returns only newer events.
Each completed transition saves its checkpoint with the next stage in the same
atomic JSON snapshot. `GET /collaboration/workflows/{id}/artifacts/{artifactId}`
reads the submitted JSON result, not current filesystem contents. POST
`{"checkpointId":"..."}` to `/collaboration/workflows/{id}/fork` to create a
paused branch at the next stage, without replaying previous stages or reusing
authorization. Use `/start` to continue. Disk changes are not reverted.

## HTTP API

Register an Agent:

```http
POST /collaboration/agents/register
Content-Type: application/json

{
  "id": "researcher",
  "name": "Researcher",
  "protocol": "http",
  "endpoint": "http://127.0.0.1:8001",
  "capabilities": ["research.web"]
}
```

Create a worker and reviewer chain:

```http
POST /collaboration/workflows
Content-Type: application/json

{
  "instruction": "Implement and verify the feature",
  "stages": [
    { "agentId": "builder", "role": "worker" },
    { "agentId": "reviewer", "role": "reviewer" },
    { "agentId": "integrator", "role": "worker" }
  ]
}
```

The composer can also send a task to one selected local Agent. Such a workflow has
one worker stage and waits in that Agent's inbox; it does not create an independent
review stage. Multi-stage workflows continue to support worker, reviewer, and
handoff chains.

Submit work:

```http
POST /collaboration/workflows/{workflowId}/stages/{stageId}/submit
Content-Type: application/json

{
  "agentId": "builder",
  "result": { "files": ["src/example.ts"], "summary": "Implemented" }
}
```

Approve or reject:

```http
POST /collaboration/workflows/{workflowId}/stages/{stageId}/approve
Content-Type: application/json

{ "agentId": "reviewer", "review": { "passed": true } }
```

```http
POST /collaboration/workflows/{workflowId}/stages/{stageId}/reject
Content-Type: application/json

{ "agentId": "reviewer", "review": "Add a regression test" }
```

Every workflow has message and event endpoints:

```text
GET /collaboration/workflows/{workflowId}/messages
GET /collaboration/workflows/{workflowId}/events
POST /collaboration/workflows/{workflowId}/messages
```

## CLI

```text
paperim collab agents list
paperim collab workflow list
paperim collab workflow create "Implement and verify" --stages "builder:worker,reviewer:reviewer"
paperim collab workflow inspect <workflow-id>
paperim collab stage submit <workflow-id> <stage-id> --agent builder --result '{"ok":true}'
paperim collab stage approve <workflow-id> <stage-id> --agent reviewer --review '{"passed":true}'
paperim collab stage reject <workflow-id> <stage-id> --agent reviewer --review '"Add tests"'
```
