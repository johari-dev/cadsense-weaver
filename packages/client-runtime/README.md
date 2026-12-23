# Client Runtime

The window's connection to the app's local server, and the state read over it. Public APIs are
organized by package subpath. The package intentionally has no root export.

## Public subpaths

| Subpath               | Responsibility                                                       |
| --------------------- | -------------------------------------------------------------------- |
| `authorization`       | WebSocket tickets for the local server                               |
| `connection`          | The one connection: target, supervision, retries and presentation    |
| `environment`         | Environment identity, descriptors, endpoints, and scoped keys        |
| `errors`              | Shared client error inspection                                       |
| `operations`          | Multi-step application workflows                                     |
| `operations/projects` | Multi-step project creation workflows                                |
| `platform`            | Services the app provides: server address, credentials and the cache |
| `rpc`                 | HTTP/RPC clients, protocol, sessions, and subscriptions              |
| `state/<domain>`      | Focused shared state, retention, reducers, and Atom constructors     |

## Dependency direction

The app provides `platform` services. `connection` composes them with `authorization` and `rpc`
to keep one session with the local server open. `state` modules consume the connection registry
and expose focused state or Atom constructors to the app's runtime. State stays keyed by
`EnvironmentId`, which names the server's data folder.

Import the narrowest relevant subpath. There is no broad `state` export: use domain paths such as
`state/shell` or `state/threads`. Subpath indices and explicitly exported domain files are public
API boundaries; all other files remain implementation details.
