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
