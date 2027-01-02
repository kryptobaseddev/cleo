---
id: t16926-keys-kept-and-named
tasks: [T16927, T16928, T16929]
kind: fix
summary: Stored keys keep their endpoint, move with an encrypted bundle, and are named when they cannot be opened
---

- A model key stored with `--base-url` is sent only to that address, in `cleo llm test`, `cleo llm stream` and every other model call. When a request names another host, it is refused before anything is sent.
- An encrypted bundle brings the model keys to another computer so that they open there. The import counts a key as restored only after it was opened, lists the others with the command that stores them again, and is then not called lossless.
- `cleo llm list` and `cleo service list` fail and name each stored key that cannot be opened on this computer, with the reason. `cleo doctor credentials` reports them too.
