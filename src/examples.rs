//! Runs the example programs in `examples/rust` (the code the website shows),
//! which use the `nanobuffer` and `sigmabuffer` crates in `sdk/rust`: each
//! accepts a buffer holding "gm", and rejects other data and every forgery a
//! caller could pass. Also drives every CPI helper of the crates (write,
//! close) through `examples/rust/sdk-tests` against the real programs.
//!
//! Builds the examples with `cargo-build-sbf` (from the Solana CLI) on first use.

use mollusk_svm::{program::create_program_account_loader_v3, result::InstructionResult, Mollusk};
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;
use std::{path::PathBuf, process::Command, sync::OnceLock};

const NANOBUFFER: Pubkey = Pubkey::from_str_const("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");
/// The placeholder address the sigmabuffer examples hardcode.
const MY_SIGMABUFFER: Pubkey =
    Pubkey::from_str_const("MySigmaProgram11111111111111111111111111111");
const EXAMPLE: Pubkey = Pubkey::from_str_const("Examp1e111111111111111111111111111111111111");
/// The authority the nanobuffer example hardcodes.
const ME: Pubkey = Pubkey::from_str_const("MyAuthority11111111111111111111111111111111");
const SYSTEM: Pubkey = Pubkey::new_from_array([0; 32]);
const BUFFER: Pubkey = Pubkey::from_str_const("Buf1111111111111111111111111111111111111111");

fn examples() -> &'static PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("examples/rust");
        let out = Command::new("cargo-build-sbf")
            .args(["--sbf-out-dir", "target/deploy"])
            .current_dir(&dir)
            .output()
            .expect("cargo-build-sbf on PATH");
        assert!(
            out.status.success(),
            "example build failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        dir.join("target/deploy")
    })
}

fn mollusk(example: &str) -> Mollusk {
    Mollusk::new(&EXAMPLE, examples().join(example).to_str().unwrap())
}

fn account(m: &Mollusk, owner: Pubkey, data: &[u8]) -> Account {
    Account {
        lamports: m.rent().minimum_balance(data.len()),
        data: data.to_vec(),
        owner,
        executable: false,
        rent_epoch: 0,
    }
}
fn nano(m: &Mollusk, owner: Pubkey, data: &[u8]) -> Account {
    account(m, owner, &[ME.as_ref(), data].concat())
}

/// Call the example with the buffer, read-only.
fn call(m: &Mollusk, buffer: Account) -> InstructionResult {
    let ix = Instruction {
        program_id: EXAMPLE,
        accounts: vec![AccountMeta::new_readonly(BUFFER, false)],
        data: vec![],
    };
    m.process_instruction(&ix, &[(BUFFER, buffer)])
}
fn err(r: &InstructionResult) -> String {
    format!("{:?}", r.raw_result)
}

#[test]
fn example_nanobuffer_reads_gm() {
    let m = mollusk("nanobuffer_example");
    let r = call(&m, nano(&m, NANOBUFFER, b"gm"));
    assert!(r.program_result.is_ok(), "{:?}", r.raw_result);

    assert!(
        err(&call(&m, nano(&m, NANOBUFFER, b"gn"))).contains("InvalidAccountData"),
        "other data"
    );
    assert!(
        err(&call(&m, nano(&m, NANOBUFFER, b"gm!"))).contains("InvalidAccountData"),
        "longer data"
    );
    let theirs = account(
        &m,
        NANOBUFFER,
        &[Pubkey::new_unique().as_ref(), b"gm"].concat(),
    );
    assert!(
        err(&call(&m, theirs)).contains("InvalidAccountData"),
        "someone else's buffer"
    );
    assert!(
        err(&call(&m, nano(&m, Pubkey::new_unique(), b"gm"))).contains("IllegalOwner"),
        "not owned by nanobuffer"
    );
    // "gm" without the 32-byte authority in front is not a nanobuffer buffer.
    assert!(
        err(&call(&m, account(&m, NANOBUFFER, b"gm"))).contains("InvalidAccountData"),
        "no header"
    );
}

#[test]
fn example_sigmabuffer_reads_gm() {
    let m = mollusk("sigmabuffer_example");
    let r = call(&m, account(&m, MY_SIGMABUFFER, b"gm"));
    assert!(r.program_result.is_ok(), "{:?}", r.raw_result);

    assert!(
        err(&call(&m, account(&m, MY_SIGMABUFFER, b"gn"))).contains("InvalidAccountData"),
        "other data"
    );
    assert!(
        err(&call(&m, account(&m, Pubkey::new_unique(), b"gm"))).contains("IllegalOwner"),
        "forged owner"
    );
    // A buffer of a different program (here nanobuffer) is a different owner too.
    assert!(
        err(&call(&m, account(&m, NANOBUFFER, b"gm"))).contains("IllegalOwner"),
        "nanobuffer's buffer"
    );
}

/// Runs `sdk-tests` op by op over [buffer, authority, program], carrying the
/// accounts from one call to the next.
struct Cpi {
    m: Mollusk,
    program: Pubkey,
    accounts: Vec<(Pubkey, Account)>,
    /// Passed as account 3 when set (the new authority for assign).
    extra: Option<Pubkey>,
}

impl Cpi {
    fn new(program: Pubkey, buffer: Account) -> Self {
        let mut m = Mollusk::new(&EXAMPLE, examples().join("sdk_tests").to_str().unwrap());
        m.add_program(&NANOBUFFER, "deploy/nanobuffer");
        m.add_program(&MY_SIGMABUFFER, &crate::sigma::build_with(&ME, "examples"));
        let wallet = Account {
            lamports: 1_000_000_000,
            data: vec![],
            owner: SYSTEM,
            executable: false,
            rent_epoch: 0,
        };
        let accounts = vec![
            (BUFFER, buffer),
            (ME, wallet),
            (program, create_program_account_loader_v3(&program)),
        ];
        Self {
            m,
            program,
            accounts,
            extra: None,
        }
    }
    fn run(&mut self, data: &[u8]) -> InstructionResult {
        let mut metas = vec![
            AccountMeta::new(BUFFER, false),
            AccountMeta::new(ME, true),
            AccountMeta::new_readonly(self.program, false),
        ];
        if let Some(key) = self.extra {
            metas.push(AccountMeta::new_readonly(key, false));
        }
        let r = self.m.process_instruction(
            &Instruction {
                program_id: EXAMPLE,
                accounts: metas,
                data: data.to_vec(),
            },
            &self.accounts,
        );
        if r.program_result.is_ok() {
            self.accounts = r.resulting_accounts.clone();
        }
        r
    }
    fn get(&self, key: &Pubkey) -> &Account {
        &self.accounts.iter().find(|(k, _)| k == key).unwrap().1
    }
}

fn write_op(op: u8, offset: u32, bytes: &[u8]) -> Vec<u8> {
    [&[op][..], &offset.to_le_bytes(), bytes].concat()
}

#[test]
fn sdk_nanobuffer_cpi_claims_writes_and_closes() {
    let m = Mollusk::default();
    let fresh = account(&m, NANOBUFFER, &[0; 32 + 2]); // as created by the system program
    let rent = fresh.lamports;
    let mut cpi = Cpi::new(NANOBUFFER, fresh);
    assert!(
        cpi.run(&write_op(1, 0, b"g")).program_result.is_ok(),
        "first write claims"
    );
    assert!(
        cpi.run(&write_op(1, 1, b"m")).program_result.is_ok(),
        "write"
    );
    assert_eq!(
        cpi.get(&BUFFER).data,
        [ME.as_ref(), b"gm"].concat(),
        "authority, then data"
    );
    assert!(
        cpi.run(&write_op(1, u32::MAX - 31, b""))
            .program_result
            .is_err(),
        "offset past the u32 tag range"
    );
    assert!(
        cpi.run(&write_op(1, 2, b"!")).program_result.is_err(),
        "write past the end"
    );
    // write_raw: data already ending in its tag (offset 1 + 32).
    assert!(
        cpi.run(&[&[5][..], b"M", &33u32.to_le_bytes()].concat())
            .program_result
            .is_ok(),
        "write_raw"
    );
    assert_eq!(&cpi.get(&BUFFER).data[32..], b"gM");
    for short in [&[5u8][..], &[5, 0], &[5, 0, 0, 0]] {
        assert!(
            cpi.run(short).program_result.is_err(),
            "write_raw refuses data shorter than the tag"
        );
    }
    assert_eq!(
        &cpi.get(&BUFFER).data[..32],
        ME.as_ref(),
        "still ours, not assigned or closed"
    );
    assert!(
        cpi.run(&[&[8][..], b"gM"].concat()).program_result.is_ok(),
        "unchecked read sees the authority and data"
    );
    assert!(
        cpi.run(&[&[8][..], b"gm"].concat()).program_result.is_err(),
        "unchecked read, other data"
    );
    let before = cpi.get(&ME).lamports;
    assert!(cpi.run(&[2]).program_result.is_ok(), "close");
    assert_eq!(cpi.get(&BUFFER).lamports, 0);
    assert_eq!(
        cpi.get(&ME).lamports,
        before + rent,
        "deposit back to the authority"
    );
}

#[test]
fn sdk_nanobuffer_cpi_assigns() {
    let m = Mollusk::default();
    let next = Pubkey::new_unique();
    let mut cpi = Cpi::new(NANOBUFFER, account(&m, NANOBUFFER, &[0; 32 + 2]));
    assert!(cpi.run(&write_op(1, 0, b"gm")).program_result.is_ok());
    cpi.accounts.push((next, Account::default()));
    cpi.extra = Some(next);
    assert!(cpi.run(&[6]).program_result.is_ok(), "assign");
    assert_eq!(&cpi.get(&BUFFER).data[..32], next.as_ref());
    assert!(
        cpi.run(&write_op(1, 0, b"x")).program_result.is_err(),
        "old authority locked out"
    );
}

#[test]
fn sdk_sigmabuffer_cpi_writes_and_closes() {
    let m = Mollusk::default();
    let fresh = account(&m, MY_SIGMABUFFER, &[0; 2]);
    let rent = fresh.lamports;
    let mut cpi = Cpi::new(MY_SIGMABUFFER, fresh);
    assert!(
        cpi.run(&write_op(3, 0, b"g")).program_result.is_ok(),
        "first write"
    );
    assert!(
        cpi.run(&write_op(3, 1, b"m")).program_result.is_ok(),
        "write"
    );
    assert_eq!(cpi.get(&BUFFER).data, b"gm");
    assert!(
        cpi.run(&write_op(3, 2, b"!")).program_result.is_err(),
        "write past the end"
    );
    assert!(
        cpi.run(&[&[7][..], b"M", &1u32.to_le_bytes()].concat())
            .program_result
            .is_ok(),
        "write_raw"
    );
    assert_eq!(cpi.get(&BUFFER).data, b"gM");
    assert!(
        cpi.run(&[7, 0, 0]).program_result.is_err(),
        "write_raw refuses data shorter than the tag"
    );
    assert!(
        cpi.run(&[&[9][..], b"gM"].concat()).program_result.is_ok(),
        "unchecked read"
    );
    assert!(
        cpi.run(&[&[9][..], b"gm"].concat()).program_result.is_err(),
        "unchecked read, other data"
    );
    let before = cpi.get(&ME).lamports;
    assert!(cpi.run(&[4]).program_result.is_ok(), "close");
    assert_eq!(cpi.get(&BUFFER).lamports, 0);
    assert_eq!(cpi.get(&ME).lamports, before + rent);
}
