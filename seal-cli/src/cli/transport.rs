//! Optional age passphrase protection for transport. The payload is the
//! standard SEAL account file (encrypted with the vault key), never a wallet
//! database, plaintext account document, signing key or recovery phrase.
use std::{
    fs::File,
    io::{IsTerminal, Read, Write},
    path::{Path, PathBuf},
};

use age::{Decryptor, Encryptor, scrypt, secrecy::SecretString};
use anyhow::Result;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use clap::Args;
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::Problem;
use crate::{
    store::{ACCOUNT_FORMAT, STACK},
    util::write_new_private,
};

const MAX_FILE: usize = 8_000_000;
// The standard binary age envelope adds a header and authentication tags.
const MAX_TRANSIT: usize = MAX_FILE + 64 * 1024;
const MAX_PASSWORD: usize = 4096;
const WORK_FACTOR: u8 = 18;

#[cfg(unix)]
fn prompt_password(label: &str) -> std::io::Result<String> {
    use rustix::termios::{OptionalActions, Termios, tcgetattr, tcsetattr};
    use std::io;

    // Disable echo *before* displaying the prompt. An immediate paste or a
    // password manager can race a prompt which first writes, then hides input.
    struct Hidden {
        tty: File,
        saved: Termios,
        bytes_read: usize,
    }
    impl Drop for Hidden {
        fn drop(&mut self) {
            let _ = tcsetattr(&self.tty, OptionalActions::Flush, &self.saved);
            let _ = writeln!(self.tty);
        }
    }
    impl Read for Hidden {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if buffer.is_empty() {
                return Ok(0);
            }
            let count = self.tty.read(buffer)?;
            // rpassword accepts EOF as the end of a line. Never turn an
            // interrupted paste or an input limit into a shorter password.
            // Allow for editing, then validate the final UTF-8 length below.
            self.bytes_read += count;
            if count == 0 || self.bytes_read > 4 * MAX_PASSWORD {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            // Return through Drop on Ctrl+C, including during confirmation.
            if buffer[..count].contains(&3) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            Ok(count)
        }
    }
    let tty = File::options().read(true).write(true).open("/dev/tty")?;
    let saved = tcgetattr(&tty)?;
    let mut hidden = saved.clone();
    hidden.make_raw();
    tcsetattr(&tty, OptionalActions::Flush, &hidden)?;
    let mut input = Hidden {
        tty,
        saved,
        bytes_read: 0,
    };
    input.tty.write_all(label.as_bytes())?;
    let config = rpassword::ConfigBuilder::new()
        .input_reader(input)
        .output_discard()
        .build();
    rpassword::read_password_with_config(config)
}

#[cfg(not(unix))]
use rpassword::prompt_password;

#[derive(Args)]
pub(super) struct Password {
    /// Prompt privately in a terminal. Never put the password on the command line
    #[arg(long, conflicts_with = "password_file")]
    password: bool,
    /// One UTF-8 line from a private file, or - for an explicit pipe. Enables password protection
    #[arg(long, value_name = "FILE")]
    password_file: Option<PathBuf>,
}

#[derive(Args)]
pub(super) struct FileAction {
    /// Input account file
    input: PathBuf,
    /// New private file to write. Existing files are never replaced
    #[arg(long)]
    output: PathBuf,
    #[command(flatten)]
    protection: Password,
}

fn password_required() -> Problem {
    Problem::new("password_required","Use --password in a terminal, --password-file FILE or --password-file - with a private pipe. Do not put passwords in arguments.")
        .field("passwordFile").usage()
}

fn invalid_password() -> Problem {
    Problem::new("invalid_password","Use one nonempty UTF-8 line of at most 4096 bytes. Keep password files private to their owner.")
        .field("passwordFile").usage()
}

fn read_line(reader: impl Read) -> Result<Zeroizing<String>> {
    let mut value = Zeroizing::new(String::new());
    reader
        .take((MAX_PASSWORD + 3) as u64)
        .read_to_string(&mut value)
        .map_err(|_| invalid_password())?;
    if value.ends_with('\n') {
        value.pop();
        if value.ends_with('\r') {
            value.pop();
        }
    }
    Ok(value)
}

impl Password {
    pub fn requested(&self) -> bool {
        self.password || self.password_file.is_some()
    }

    pub fn read(&self, confirm: bool, machine: bool) -> Result<SecretString> {
        let password = match &self.password_file {
            Some(path) if path == Path::new("-") => {
                if std::io::stdin().is_terminal() {
                    return Err(password_required().into());
                }
                read_line(std::io::stdin().lock())?
            }
            Some(path) => {
                let file = File::open(path).map_err(|_| invalid_password())?;
                let meta = file.metadata().map_err(|_| invalid_password())?;
                if !meta.is_file() {
                    return Err(invalid_password().into());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if meta.permissions().mode() & 0o077 != 0 {
                        return Err(invalid_password().into());
                    }
                }
                read_line(file)?
            }
            None => {
                if machine || !std::io::stdin().is_terminal() {
                    return Err(password_required().into());
                }
                let prompt = |label| -> Result<Zeroizing<String>> {
                    prompt_password(label)
                        .map(Zeroizing::new)
                        .map_err(|_| password_required().into())
                };
                let pass = prompt("Transport password: ")?;
                if confirm && pass != prompt("Confirm transport password: ")? {
                    return Err(Problem::new(
                        "password_mismatch",
                        "The passwords did not match. No file was written.",
                    )
                    .into());
                }
                pass
            }
        };
        if password.len() > MAX_PASSWORD
            || password.trim().is_empty()
            || password.contains(['\n', '\r', '\0'])
        {
            return Err(invalid_password().into());
        }
        Ok(SecretString::from(password.as_str()))
    }
}

fn invalid_account() -> Problem {
    Problem::new(
        "invalid_account_file",
        "Expected a standard SEAL account file of at most 8,000,000 bytes.",
    )
    .field("input")
}

// Check the outer structure without the words. Only a full account import
// can authenticate the vault ciphertext and establish ownership.
fn check(bytes: &[u8]) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Header {
        format: String,
        stack: String,
        nonce: String,
        ciphertext: String,
    }
    if bytes.len() > MAX_FILE {
        return Err(invalid_account().into());
    }
    let header: Header = serde_json::from_slice(bytes).map_err(|_| invalid_account())?;
    if header.format != ACCOUNT_FORMAT
        || header.stack != STACK
        || STANDARD
            .decode(&header.nonce)
            .ok()
            .is_none_or(|nonce| nonce.len() != 12)
        || STANDARD
            .decode(&header.ciphertext)
            .ok()
            .is_none_or(|data| data.len() < 16)
    {
        return Err(invalid_account().into());
    }
    Ok(())
}

fn read(path: &Path) -> Result<Vec<u8>> {
    let error = || {
        Problem::new(
            "invalid_input",
            "Cannot read this account file. Check its size and path.",
        )
        .field("input")
    };
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| error())?
        .take((MAX_TRANSIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| error())?;
    if bytes.len() > MAX_TRANSIT {
        return Err(error().into());
    }
    Ok(bytes)
}

fn encrypt(account: &[u8], password: SecretString) -> Result<Vec<u8>> {
    let mut recipient = scrypt::Recipient::new(password);
    // Pin the cost across debug and release builds and across devices.
    recipient.set_work_factor(WORK_FACTOR);
    let encryptor = Encryptor::with_recipients(std::iter::once(&recipient as &dyn age::Recipient))?;
    let mut result = Vec::new();
    let mut stream = encryptor.wrap_output(&mut result)?;
    stream.write_all(account)?;
    stream.finish()?;
    Ok(result)
}

fn decryption_failed() -> Problem {
    Problem::new(
        "decryption_failed",
        "Cannot open this age transfer. Check the password and the complete file. Nothing was imported or written.",
    )
}

fn decrypt(bytes: &[u8], password: SecretString) -> Result<Vec<u8>> {
    let decryptor = Decryptor::new_buffered(bytes).map_err(|_| decryption_failed())?;
    if !decryptor.is_scrypt() {
        return Err(decryption_failed().into());
    }
    let mut identity = scrypt::Identity::new(password);
    identity.set_max_work_factor(WORK_FACTOR + 1);
    let reader = decryptor
        .decrypt(std::iter::once(&identity as &dyn age::Identity))
        .map_err(|_| decryption_failed())?;
    let mut account = Vec::new();
    // Authenticate the final chunk and verify the size before creating an
    // output file or allowing the account importer to see the document.
    reader
        .take((MAX_FILE + 1) as u64)
        .read_to_end(&mut account)
        .map_err(|_| decryption_failed())?;
    check(&account)?;
    Ok(account)
}

pub(super) fn account_file(path: &Path, password: Option<SecretString>) -> Result<Vec<u8>> {
    let bytes = read(path)?;
    if let Some(pass) = password {
        return decrypt(&bytes, pass);
    }
    if bytes.starts_with(b"age-encryption.org/") {
        return Err(password_required().into());
    }
    check(&bytes)?;
    Ok(bytes)
}

pub(super) fn write_export(
    output: &Path,
    bytes: Vec<u8>,
    password: Option<SecretString>,
) -> Result<Value> {
    check(&bytes)?;
    let protected = password.is_some();
    let result = match password {
        Some(pass) => encrypt(&bytes, pass)?,
        None => bytes,
    };
    write_new_private(output, &result).map_err(|_| {
        Problem::new(
            "output_unavailable",
            "Choose a new writable private file. Existing files are never overwritten.",
        )
        .field("output")
    })?;
    Ok(
        json!({"file":output,"format":if protected {"age"}else{ACCOUNT_FORMAT},
        "passwordProtected":protected,"requiresRecoveryWords":true}),
    )
}

impl FileAction {
    pub fn run(&self, wrap: bool, machine: bool) -> Result<Value> {
        let pass = self.protection.read(wrap, machine)?;
        if wrap {
            write_export(&self.output, account_file(&self.input, None)?, Some(pass))
        } else {
            write_export(&self.output, account_file(&self.input, Some(pass))?, None)
        }
    }
}
