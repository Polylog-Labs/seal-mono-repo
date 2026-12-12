/** Owned loopback TLS PostgreSQL for local development and isolated tests. */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
export async function freePort() {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

export async function startLocalPostgres(directory: string) {
  if (process.getuid?.() === 0)
    throw new Error("Run local PostgreSQL as a non-root user.");
  const bin =
    process.env.SEAL_LOCAL_PG_BIN ||
    process.env.SEAL_TEST_PG_BIN ||
    (await exec("pg_config", ["--bindir"]).then(
      (result) => result.stdout.trim(),
      () => "/opt/homebrew/opt/postgresql@17/bin",
    ));
  if (!(await exists(join(bin, "initdb"))))
    throw new Error(
      "Install PostgreSQL or set SEAL_LOCAL_PG_BIN to its bin directory.",
    );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const data = join(directory, "data"),
    cert = join(directory, "server.crt"),
    key = join(directory, "server.key"),
    passwordFile = join(directory, "password");
  const env = { PATH: process.env.PATH, SSL_CERT_FILE: cert, LC_ALL: "C" };
  const run = (
    command: string,
    args: string[],
    variables: NodeJS.ProcessEnv = env,
  ) =>
    exec(command, args, {
      env: variables,
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
  const initialized = await exists(join(data, "PG_VERSION"));
  if (
    initialized &&
    (await run(join(bin, "pg_ctl"), ["-D", data, "status"]).then(
      () => true,
      () => false,
    ))
  )
    throw new Error("This local PostgreSQL directory is already running.");
  const password = initialized
    ? (await readFile(passwordFile, "utf8")).trim()
    : randomBytes(32).toString("hex");
  const port = await freePort();
  let started = false;
  const stop = async () => {
    if (started) {
      await run(join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"]);
      started = false;
    }
  };
  try {
    if (!initialized) {
      await writeFile(passwordFile, password, { mode: 0o600, flag: "wx" });
      await run(join(bin, "initdb"), [
        "-D",
        data,
        "-U",
        "seal_test_admin",
        "--auth-host=scram-sha-256",
        "--auth-local=trust",
        `--pwfile=${passwordFile}`,
        "--no-locale",
        "-E",
        "UTF8",
      ]);
    }
    await run("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "7",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-keyout",
      key,
      "-out",
      cert,
    ]);
    const quote = (value: string) => value.replaceAll("'", "''");
    await writeFile(
      join(data, "postgresql.conf"),
      `listen_addresses='127.0.0.1'\nport=${port}\nunix_socket_directories=''\nssl=on\nssl_cert_file='${quote(cert)}'\nssl_key_file='${quote(key)}'\n`,
      { mode: 0o600 },
    );
    await run(join(bin, "pg_ctl"), [
      "-D",
      data,
      "-l",
      join(directory, "postgres.log"),
      "-w",
      "start",
    ]);
    started = true;
    const clientEnv = {
      ...env,
      PGHOST: "127.0.0.1",
      PGPORT: String(port),
      PGUSER: "seal_test_admin",
      PGPASSWORD: password,
      PGDATABASE: "postgres",
      PGSSLMODE: "verify-full",
      PGSSLROOTCERT: cert,
      PGCHANNELBINDING: "require",
    };
    return {
      admin: `postgresql://seal_test_admin:${password}@127.0.0.1:${port}/postgres?sslmode=require&channel_binding=require`,
      env,
      stop,
      async dump(archive: string) {
        await run(
          join(bin, "pg_dump"),
          ["--format=custom", "--file", archive],
          clientEnv,
        );
      },
      async restore(archive: string) {
        await run(
          join(bin, "pg_restore"),
          ["--single-transaction", "--dbname", "postgres", archive],
          clientEnv,
        );
      },
      async sql(query: string) {
        const result = await run(
          join(bin, "psql"),
          ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", query],
          clientEnv,
        );
        return result.stdout.trim();
      },
    };
  } catch {
    await stop();
    throw new Error("Local PostgreSQL could not start; inspect its local log.");
  }
}
