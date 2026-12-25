//! Runs the example programs in `examples/rust` (the code the website shows),
//! which use the `nanobuffer` crate in `sdk/rust`: each
//! accepts a buffer holding "gm", and rejects other data and every forgery a
//! caller could pass. Also drives every CPI helper of the crate (write,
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
/// The authority of the buffers in these tests.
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

/// Call the example with `data`, and with the buffer and `ME` (signing or not) if there is one.
fn call_with(m: &Mollusk, buffer: Option<Account>, signs: bool, data: &[u8]) -> InstructionResult {
    let accounts = buffer.map_or(vec![], |b| vec![(BUFFER, b), (ME, Account::default())]);
    let metas = accounts
        .iter()
        .map(|(key, _)| AccountMeta::new_readonly(*key, signs && *key == ME))
        .collect();
    let ix = Instruction {
        program_id: EXAMPLE,
        accounts: metas,
        data: data.to_vec(),
    };
    m.process_instruction(&ix, &accounts)
}
/// Call the sigmabuffer example with the buffer, read-only.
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
fn example_accepts_an_argument_inline_or_in_a_buffer() {
    let m = mollusk("nanobuffer_example");
    let proof: Vec<u8> = (0..5000u32).map(|i| (i * 7) as u8).collect();
    let hash = solana_sha256_hasher::hash(&proof).to_bytes();
    let buffer = account(&m, NANOBUFFER, &[ME.as_ref(), &proof].concat());

    // The same handler: the bytes inline, or in a buffer its authority signs for.
    let inline = call_with(&m, None, false, &[&hash[..], &proof].concat());
    assert!(inline.program_result.is_ok(), "{:?}", inline.raw_result);
    let buffered = call_with(&m, Some(buffer.clone()), true, &hash);
    assert!(buffered.program_result.is_ok(), "{:?}", buffered.raw_result);
    println!(
        "CU for 5000 bytes: inline {}, buffer {}",
        inline.compute_units_consumed, buffered.compute_units_consumed
    );
    // An empty argument is an argument.
    let empty = solana_sha256_hasher::hash(&[]).to_bytes();
    assert!(call_with(&m, None, false, &empty).program_result.is_ok());

    assert!(
        err(&call_with(&m, Some(buffer.clone()), false, &hash))
            .contains("MissingRequiredSignature"),
        "a buffer whose authority didn't sign"
    );
    assert!(
        err(&call_with(
            &m,
            Some(buffer.clone()),
            true,
            &[&hash[..], b"x"].concat()
        ))
        .contains("InvalidArgument"),
        "both supplied"
    );
    let mut tampered = buffer.clone();
    tampered.data[32 + 4999] ^= 1;
    assert!(
        err(&call_with(&m, Some(tampered), true, &hash)).contains("InvalidInstructionData"),
        "one bit off"
    );
    let mut foreign = buffer;
    foreign.owner = Pubkey::new_unique();
    assert!(
        err(&call_with(&m, Some(foreign), true, &hash)).contains("IllegalOwner"),
        "not owned by nanobuffer"
    );
    assert!(
        err(&call_with(
            &m,
            Some(account(&m, NANOBUFFER, b"gm")),
            true,
            &hash
        ))
        .contains("InvalidAccountData"),
        "too short to be a buffer"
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
        self.run_as(ME, true, data)
    }
    /// Calls the test program with `second` as account 1, signing or not.
    fn run_as(&mut self, second: Pubkey, signs: bool, data: &[u8]) -> InstructionResult {
        let mut metas = vec![
            AccountMeta::new(BUFFER, false),
            AccountMeta::new(second, signs),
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
    assert!(cpi.run(&write_op(1, 1, b"M")).program_result.is_ok());
    assert!(
        cpi.run(&write_op(1, 0, b"")).program_result.is_ok(),
        "an empty write sends nothing: it must not reach the program as a Close"
    );
    assert_eq!(cpi.get(&BUFFER).data, [ME.as_ref(), b"gM"].concat());
    assert!(
        cpi.run(&[&[8][..], b"gM"].concat()).program_result.is_ok(),
        "parse sees the authority and data"
    );
    assert!(
        cpi.run(&[&[8][..], b"gm"].concat()).program_result.is_err(),
        "parse, other data"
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
    assert!(cpi.run(&write_op(3, 1, b"M")).program_result.is_ok());
    assert!(
        cpi.run(&write_op(3, 0, b"")).program_result.is_ok(),
        "an empty write sends nothing: it must not reach the program as a Close"
    );
    assert_eq!(cpi.get(&BUFFER).data, b"gM");
    assert!(
        cpi.run(&[&[9][..], b"gM"].concat()).program_result.is_ok(),
        "unchecked read"
    );
    assert!(
        cpi.run(&[&[9][..], b"gm"].concat()).program_result.is_err(),
        "parse, other data"
    );
    let before = cpi.get(&ME).lamports;
    assert!(cpi.run(&[4]).program_result.is_ok(), "close");
    assert_eq!(cpi.get(&BUFFER).lamports, 0);
    assert_eq!(cpi.get(&ME).lamports, before + rent);
}

/// A buffer the attacker filled through the real program, then assigned to `ME`.
fn assigned_to_me() -> Account {
    let m = Mollusk::new(&NANOBUFFER, "deploy/nanobuffer");
    let attacker = Pubkey::new_unique();
    let wallet = Account {
        lamports: 1_000_000_000,
        ..Account::default()
    };
    let metas = vec![
        AccountMeta::new(BUFFER, false),
        AccountMeta::new(attacker, true),
        AccountMeta::new_readonly(ME, false),
    ];
    let mut accounts = vec![
        (BUFFER, account(&m, NANOBUFFER, &[0; 32 + 2])),
        (attacker, wallet),
        (ME, Account::default()),
    ];
    // Write "gm" at offset 0 (tag 32), claiming the buffer; then Assign to ME, who signs nothing.
    for data in [[&b"gm"[..], &32u32.to_le_bytes()].concat(), vec![0]] {
        let r = m.process_instruction(
            &Instruction {
                program_id: NANOBUFFER,
                accounts: metas.clone(),
                data,
            },
            &accounts,
        );
        assert!(r.program_result.is_ok(), "{:?}", r.raw_result);
        accounts = r.resulting_accounts;
    }
    accounts.swap_remove(0).1
}

#[test]
fn a_buffer_assigned_to_you_is_not_your_data() {
    let forged = assigned_to_me();
    assert_eq!(forged.data, [ME.as_ref(), b"gm"].concat());
    let mut cpi = Cpi::new(NANOBUFFER, forged);
    let op = |op: u8| [&[op][..], b"gm"].concat();
    // The authority check alone accepts bytes ME never wrote or signed for...
    assert!(cpi.run_as(ME, false, &op(8)).program_result.is_ok());
    assert!(cpi.run_as(ME, false, &op(12)).program_result.is_ok());
    // ...so read also wants ME's signature, which is ME choosing this buffer.
    assert!(err(&cpi.run_as(ME, false, &op(11))).contains("MissingRequiredSignature"));
    let (read, argument) = (cpi.run_as(ME, true, &op(11)), cpi.run_as(ME, true, &op(14)));
    assert!(read.program_result.is_ok() && argument.program_result.is_ok());
    println!(
        "CU: read {}, argument {}",
        read.compute_units_consumed, argument.compute_units_consumed
    );
}

#[test]
fn bytes_can_change_between_steps_until_the_buffer_is_frozen() {
    let m = Mollusk::default();
    let fresh = account(&m, NANOBUFFER, &[0; 32 + 2]);
    let rent = fresh.lamports;
    let mut cpi = Cpi::new(NANOBUFFER, fresh);
    let read = |op: u8, data: &[u8]| [&[op][..], data].concat();
    assert!(cpi.run(&write_op(1, 0, b"gm")).program_result.is_ok());

    // Step one verifies "gm"; before step two, the authority rewrites it.
    assert!(cpi.run(&read(10, b"gm")).program_result.is_ok());
    assert!(cpi.run(&write_op(1, 1, b"n")).program_result.is_ok());
    assert!(cpi.run(&read(10, b"gm")).program_result.is_err());
    assert!(cpi.run(&read(10, b"gn")).program_result.is_ok());

    // Assigned to the reading program's PDA, nobody outside that program can write or close.
    let (pda, bump) = Pubkey::find_program_address(&[b"hold"], &EXAMPLE);
    cpi.accounts.push((pda, Account::default()));
    cpi.extra = Some(pda);
    assert!(cpi.run(&[6]).program_result.is_ok(), "assign to the PDA");
    assert!(cpi.run(&write_op(1, 1, b"m")).program_result.is_err());
    assert!(cpi.run(&[2]).program_result.is_err(), "nor close");
    assert!(cpi
        .run_as(pda, false, &read(12, b"gn"))
        .program_result
        .is_ok());
    assert!(
        err(&cpi.run_as(ME, true, &read(12, b"gn"))).contains("InvalidAccountData"),
        "not held by that key"
    );

    // Done: the program signs for its PDA and hands the buffer back, and the uploader closes it.
    cpi.extra = Some(ME);
    let r = cpi.run_as(pda, false, &[13, bump]);
    assert!(r.program_result.is_ok(), "{:?}", r.raw_result);
    assert_eq!(&cpi.get(&BUFFER).data[..32], ME.as_ref());
    let before = cpi.get(&ME).lamports;
    assert!(cpi.run(&[2]).program_result.is_ok(), "close");
    assert_eq!(cpi.get(&ME).lamports, before + rent, "the deposit is back");
}

#[test]
fn cpi_writes_larger_than_a_chunk_land_whole() {
    let bytes: Vec<u8> = (0..2500u32).map(|i| i as u8).collect();
    for (program, header, op) in [(NANOBUFFER, 32, 1), (MY_SIGMABUFFER, 0, 3)] {
        let m = Mollusk::default();
        let mut cpi = Cpi::new(program, account(&m, program, &vec![0; header + 2507]));
        let r = cpi.run(&write_op(op, 7, &bytes));
        assert!(r.program_result.is_ok(), "{:?}", r.raw_result);
        assert_eq!(&cpi.get(&BUFFER).data[header + 7..], bytes);
    }
}
