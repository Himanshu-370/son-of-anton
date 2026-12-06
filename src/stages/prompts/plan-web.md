
## Web projects (serve and url)

This is a web project, so `commands.serve` and `commands.url` are REQUIRED (set both).

- `serve`: starts the app in the foreground (it must not exit) on a fixed port, and binds to `0.0.0.0` so the browser check and the owner's Run button can reach it from outside its container (for example `npm run dev -- --host 0.0.0.0 --port 3000`). A server you write yourself must listen on `process.env.HOST || '0.0.0.0'`. Never hard-code `127.0.0.1` or `localhost` as the bind address: the app then answers only inside its container.
- `url`: where the app listens, as `http://localhost:<port>` or `http://127.0.0.1:<port>`, optionally with a path. The port must match `serve`.
