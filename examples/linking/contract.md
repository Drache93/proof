# Contract: toy-linking@0

A toy phone-to-mac link, with the shape of two bugs a real linking review found. It's here to show the checker catching them. Run it with `LINK_BUG=no-error-listener` or `LINK_BUG=lag` to put a bug back.

## Events

| Event | Emitted by | Data |
|---|---|---|
| `conn.opened` | phone | `conn`, `peer` |
| `conn.error_handled` | phone | `conn` |
| `conn.closed` | phone | `conn` |
| `msg.sent` / `msg.resent` | phone | `id`, `conn` |
| `msg.applied` | mac | `id` |
| `sync.requested` | mac | `have` |
| `fault.drop` | sim | `conn` |
| `fault.restart` | sim | `device` |

## Rules

### LINK-01: A dropped connection is handled, closed once, and then left alone
- proof: internals, determinism
- scenario: sync
- seeds: 30

```ruby check
forall fault.drop {conn: $c}:
  conn.error_handled {conn: $c} before conn.closed {conn: $c}
  once conn.closed {conn: $c}
  forall conn.closed {conn: $c}:
    never * {conn: $c}
```

### LINK-02: Every message is applied exactly once, even across a restart
- proof: determinism
- scenario: sync
- seeds: 30

```ruby check
forall msg.sent {id: $id}:
  once msg.applied {id: $id}
```

### LINK-03: The link feels instant
- proof: human

