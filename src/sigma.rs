//! Tests for sigmabuffer (src/sigmabuffer): unit tests plus a
//! differential fuzzer against a reference model.
//!
//! The program bakes its authority in at build time, so these tests build it
//! from source with `TEST_AUTHORITY` (sbpf must be on PATH). That also means
//! every run tests the current source, not a stale deploy/ artifact.

use crate::fuzz::{flags_of, partially_zero, store, Rng};
use mollusk_svm::{result::InstructionResult, Mollusk};
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;
use std::{path::PathBuf, process::Command, sync::OnceLock};

const SYSTEM: Pubkey = Pubkey::new_from_array([0; 32]);
const TEST_AUTHORITY: Pubkey =
    Pubkey::from_str_const("Auth111111111111111111111111111111111111111");

/// `authority.s` contents for `key`: four little-endian u64 words.
pub fn authority_source(key: &Pubkey) -> String {
    let b = key.to_bytes();
    (0..4)
        .map(|i| {
            format!(
                ".equ AUTHORITY_{i}, 0x{:016x}\n",
                u64::from_le_bytes(b[i * 8..i * 8 + 8].try_into().unwrap())
            )
        })
        .collect()
}

/// Build sigmabuffer from source with `key` baked in; returns the
/// program path for Mollusk (without `.so`).
pub(crate) fn build_with(key: &Pubkey, tag: &str) -> String {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dir = root.join("target").join(format!("sigmabuffer-{tag}"));
    let src = dir.join("src");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::copy(
        root.join("src/sigmabuffer/sigmabuffer.s"),
        src.join("sigmabuffer.s"),
    )
    .unwrap();
    std::fs::write(src.join("authority.s"), authority_source(key)).unwrap();
    let out = Command::new("sbpf")
        .args([
            "build",
            "-i",
            src.join("sigmabuffer.s").to_str().unwrap(),
            "-d",
            dir.join("deploy").to_str().unwrap(),
        ])
        .output()
        .expect("sbpf on PATH");
    assert!(
        out.status.success() && !String::from_utf8_lossy(&out.stdout).contains("rror"),
        "sbpf build failed: {out:?}"
    );
    dir.join("deploy/sigmabuffer").to_str().unwrap().to_string()
}

fn program() -> &'static str {
    static P: OnceLock<String> = OnceLock::new();
    P.get_or_init(|| build_with(&TEST_AUTHORITY, "test"))
}

const PROGRAM_ID: Pubkey = Pubkey::from_str_const("Sigma11111111111111111111111111111111111111");

fn mollusk(path: &str, vasa: bool, dm: bool) -> Mollusk {
    let mut m = Mollusk::new(&PROGRAM_ID, path);
    let mut fs = *m.feature_set();
    fs.virtual_address_space_adjustments = vasa;
    fs.account_data_direct_mapping = dm;
    m.set_feature_set(fs);
    m
}

const RUNTIMES: [(&str, bool, bool); 3] = [
    ("vasa+dm", true, true),
    ("vasa", true, false),
    ("legacy", false, false),
];

fn each_runtime(f: impl Fn(&Mollusk)) {
    for (_, vasa, dm) in RUNTIMES {
        f(&mollusk(program(), vasa, dm));
    }
}

fn buffer(m: &Mollusk, len: usize) -> Account {
    Account {
        lamports: m.rent().minimum_balance(len),
        data: vec![0; len],
        owner: PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
    }
}
fn wallet() -> Account {
    Account {
        lamports: 10_000_000_000,
        data: vec![],
        owner: SYSTEM,
        executable: false,
        rent_epoch: 0,
    }
}
fn tagged(body: &[u8], tag: u32) -> Vec<u8> {
    [body, &tag.to_le_bytes()].concat()
}
fn ix(data: Vec<u8>, buffer: Pubkey, authority: Pubkey, signer: bool) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(buffer, false),
            AccountMeta {
                pubkey: authority,
                is_signer: signer,
                is_writable: true,
            },
        ],
        data,
    }
}
fn custom(r: &InstructionResult) -> String {
    format!("{:?}", r.raw_result)
}
fn get<'a>(r: &'a InstructionResult, k: &Pubkey) -> &'a Account {
    &r.resulting_accounts
        .iter()
        .find(|(key, _)| key == k)
        .unwrap()
        .1
}

#[test]
fn sigma_write_close_and_bounds() {
    each_runtime(|m| {
        let b = Pubkey::new_unique();
        let a = TEST_AUTHORITY;
        let accounts = [(b, buffer(m, 1000)), (a, wallet())];
        // Write at the start, the exact end, and one past it.
        let r = m.process_instruction(&ix(tagged(&[1, 2, 3], 0), b, a, true), &accounts);
        assert!(r.raw_result.is_ok());
        assert_eq!(&get(&r, &b).data[..3], &[1, 2, 3]);
        let r = m.process_instruction(&ix(tagged(&[9; 100], 900), b, a, true), &accounts);
        assert!(r.raw_result.is_ok());
        assert_eq!(&get(&r, &b).data[900..], &[9; 100][..]);
        assert_eq!(
            custom(&m.process_instruction(&ix(tagged(&[9; 100], 901), b, a, true), &accounts)),
            "Err(Custom(1))"
        );
        assert_eq!(
            custom(&m.process_instruction(&ix(tagged(&[0], u32::MAX), b, a, true), &accounts)),
            "Err(Custom(1))"
        );
        // A zero-byte write is in bounds up to data_len.
        assert!(m
            .process_instruction(&ix(tagged(&[], 1000), b, a, true), &accounts)
            .raw_result
            .is_ok());
        assert_eq!(
            custom(&m.process_instruction(&ix(tagged(&[], 1001), b, a, true), &accounts)),
            "Err(Custom(1))"
        );
        // Close: empty data (and anything shorter than an offset) drains the lamports.
        for data in [vec![], vec![0xff], vec![1, 2, 3]] {
            let r = m.process_instruction(&ix(data, b, a, true), &accounts);
            assert!(r.raw_result.is_ok());
            assert_eq!(get(&r, &b).lamports, 0);
            assert_eq!(
                get(&r, &a).lamports,
                wallet().lamports + buffer(m, 1000).lamports
            );
        }
    });
}

#[test]
fn sigma_rejects_other_signers() {
    each_runtime(|m| {
        let b = Pubkey::new_unique();
        let attacker = Pubkey::new_unique();
        let accounts = [
            (b, buffer(m, 100)),
            (attacker, wallet()),
            (TEST_AUTHORITY, wallet()),
        ];
        for data in [tagged(&[1], 0), vec![]] {
            assert_eq!(
                custom(&m.process_instruction(&ix(data.clone(), b, attacker, true), &accounts)),
                "Err(Custom(1))"
            );
            assert_eq!(
                custom(&m.process_instruction(&ix(data, b, TEST_AUTHORITY, false), &accounts)),
                "Err(Custom(1))"
            );
        }
    });
}

#[test]
fn sigma_default_build_accepts_nobody() {
    // The committed authority.s is the zero key; nobody can sign for it.
    let src = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/sigmabuffer/authority.s"
    ))
    .unwrap();
    assert!(
        src.contains(&authority_source(&SYSTEM)),
        "commit authority.s with the zero key"
    );
    let path = build_with(&SYSTEM, "default");
    let m = mollusk(&path, true, true);
    let b = Pubkey::new_unique();
    let a = Pubkey::new_unique();
    let r = m.process_instruction(
        &ix(tagged(&[1], 0), b, a, true),
        &[(b, buffer(&m, 10)), (a, wallet())],
    );
    assert_eq!(custom(&r), "Err(Custom(1))");
}

#[test]
fn sigma_compute_units() {
    let m = mollusk(program(), true, true);
    let b = Pubkey::new_unique();
    let accounts = [(b, buffer(&m, 100_000)), (TEST_AUTHORITY, wallet())];
    let cu = |data: Vec<u8>| {
        let r = m.process_instruction(&ix(data, b, TEST_AUTHORITY, true), &accounts);
        assert!(r.raw_result.is_ok(), "{:?}", r.raw_result);
        r.compute_units_consumed
    };
    let w1 = cu(tagged(&[7; 1024], 10));
    let w4 = cu(tagged(&[7; 4000], 10));
    let close = cu(vec![]);
    eprintln!(
        "sigmabuffer compute units:\n  write (1 KB) {w1}\n  write (4 KB) {w4}\n  close {close}"
    );
    // Pinned: the TS SDK requests these exact limits.
    assert_eq!(w1, 30 + 10);
    assert_eq!(w4, 30 + 16);
    assert_eq!(close, 28);
}

// ------------------------------------------------------------------ fuzzing

#[derive(Debug)]
enum Expect {
    Ok { buffer: Account, authority: Account },
    Custom(u32),
    Err,
    UnchangedOrErr,
}

fn model(
    program_id: &Pubkey,
    metas: &[AccountMeta],
    accounts: &[(Pubkey, Account)],
    data: &[u8],
) -> Expect {
    if metas.len() < 2 {
        return Expect::Err;
    }
    let get = |k: &Pubkey| accounts.iter().find(|(key, _)| key == k).unwrap().1.clone();
    let (bkey, akey) = (metas[0].pubkey, metas[1].pubkey);
    let (buf, auth) = (get(&bkey), get(&akey));
    let (_, b_writable) = flags_of(metas, &bkey);
    let (a_signer, a_writable) = flags_of(metas, &akey);
    if !(a_signer && a_writable && !auth.executable) || akey != TEST_AUTHORITY {
        return Expect::Custom(1);
    }
    let modifiable = buf.owner == *program_id && b_writable && !buf.executable;
    let len = data.len();
    if len < 4 {
        // Close: drain the buffer's lamports into the authority.
        if akey == bkey || !modifiable {
            return Expect::Err;
        }
        let mut na = auth.clone();
        na.lamports += buf.lamports;
        let mut nb = buf.clone();
        nb.lamports = 0;
        return Expect::Ok {
            buffer: nb,
            authority: na,
        };
    }
    let tag = u32::from_le_bytes(data[len - 4..].try_into().unwrap()) as u64;
    let n = (len - 4) as u64;
    if tag + n > buf.data.len() as u64 {
        return Expect::Custom(1);
    }
    let mut nb = buf.clone();
    store(&mut nb.data, tag as usize, &data[..len - 4]);
    if !modifiable {
        return if nb.data == buf.data {
            Expect::UnchangedOrErr
        } else {
            Expect::Err
        };
    }
    let authority = if akey == bkey { nb.clone() } else { auth };
    Expect::Ok {
        buffer: nb,
        authority,
    }
}

#[test]
fn sigma_fuzz_against_reference_model() {
    let cases: u64 = std::env::var("FUZZ_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30_000);
    let seed: u64 = std::env::var("FUZZ_SEED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0x5191e);
    let ms: Vec<_> = RUNTIMES
        .iter()
        .map(|(n, v, d)| (*n, mollusk(program(), *v, *d)))
        .collect();
    let mut r = Rng(seed);
    let mut outcomes = std::collections::BTreeMap::<String, u64>::new();
    for case_no in 0..cases {
        let (config, m) = &ms[r.below(3) as usize];
        let a = TEST_AUTHORITY;
        let b = Pubkey::new_unique();
        // Near-collision attacker keys make every word of the compare matter.
        let x = if r.chance(50) {
            let mut k = a.to_bytes();
            k[r.below(32) as usize] ^= 1 + r.below(255) as u8;
            Pubkey::new_from_array(k)
        } else if r.chance(20) {
            Pubkey::new_from_array(partially_zero(&mut r))
        } else {
            Pubkey::new_unique()
        };
        let blen = match r.below(5) {
            0 => r.below(8) as usize,
            1 => r.below(300) as usize,
            2 => r.below(25_000) as usize,
            _ => r.below(2_000) as usize,
        };
        let owner = match r.below(10) {
            0 => SYSTEM,
            1 => Pubkey::new_unique(),
            _ => PROGRAM_ID,
        };
        let buf = Account {
            lamports: m.rent().minimum_balance(blen) + r.below(1000),
            data: r.bytes(blen),
            owner,
            executable: owner != PROGRAM_ID && r.chance(10),
            rent_epoch: 0,
        };
        let alen = if r.chance(15) {
            r.below(300) as usize
        } else {
            0
        };
        let auth = Account {
            lamports: m.rent().minimum_balance(alen) + r.below(1 << 40),
            data: r.bytes(alen),
            owner: SYSTEM,
            executable: r.chance(2),
            rent_epoch: 0,
        };
        let xacc = wallet();

        let well_formed = r.chance(50);
        let count = if well_formed {
            2
        } else {
            r.pick(&[0usize, 1, 2, 2, 2, 3])
        };
        let pool = [b, a, a, x, x];
        let mut metas = Vec::new();
        for i in 0..count {
            let key = if i == 0 {
                if r.chance(95) {
                    b
                } else {
                    r.pick(&[a, x])
                }
            } else if well_formed {
                a
            } else {
                r.pick(&pool)
            };
            let (s, w) = if well_formed && i == 1 {
                (true, true)
            } else {
                (r.chance(75), r.chance(85))
            };
            metas.push(AccountMeta {
                pubkey: key,
                is_signer: s,
                is_writable: w,
            });
        }
        let mut accounts = vec![(b, buf), (a, auth), (x, xacc)];
        accounts.retain(|(k, _)| metas.iter().any(|m| &m.pubkey == k));

        let n = match r.below(4) {
            0 => 0,
            1 => r.below(blen as u64 + 2) as usize,
            _ => r.below(1_200) as usize,
        };
        let tag: u32 = match r.below(8) {
            0 => 0,
            1 => blen.saturating_sub(n) as u32,
            2 => (blen + 1).saturating_sub(n) as u32,
            3 => u32::MAX,
            4 => u32::MAX - r.below(4) as u32,
            5 => r.next() as u32,
            _ => r.below(blen as u64 + 1) as u32,
        };
        let data = match r.below(10) {
            0 => {
                let k = r.below(4) as usize;
                r.bytes(k)
            }
            1 => vec![],
            _ => tagged(&r.bytes(n), tag),
        };

        let expect = model(&PROGRAM_ID, &metas, &accounts, &data);
        let label = match &expect {
            Expect::Ok { .. } => "ok".to_string(),
            Expect::Custom(c) => format!("custom {c}"),
            Expect::Err => "runtime err".into(),
            Expect::UnchangedOrErr => "noop-or-err".into(),
        };
        *outcomes.entry(label).or_default() += 1;

        let ins = Instruction {
            program_id: PROGRAM_ID,
            accounts: metas.clone(),
            data: data.clone(),
        };
        let res = m.process_instruction(&ins, &accounts);
        let after = |k: &Pubkey| {
            res.resulting_accounts
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, a)| a.clone())
        };
        let ok = match &expect {
            Expect::Custom(c) => custom(&res) == format!("Err(Custom({c}))"),
            Expect::Err => res.raw_result.is_err(),
            Expect::UnchangedOrErr => {
                res.raw_result.is_err()
                    || accounts.iter().all(|(k, a)| after(k).as_ref() == Some(a))
            }
            Expect::Ok { buffer, authority } => {
                let total = |f: &dyn Fn(&Pubkey, &Account) -> u64| {
                    accounts.iter().map(|(k, a)| f(k, a) as u128).sum::<u128>()
                };
                res.raw_result.is_ok()
                    && after(&metas[0].pubkey).as_ref() == Some(buffer)
                    && after(&metas[1].pubkey).as_ref() == Some(authority)
                    && accounts.iter().all(|(k, a)| {
                        *k == metas[0].pubkey
                            || *k == metas[1].pubkey
                            || after(k).as_ref() == Some(a)
                    })
                    && total(&|_, a| a.lamports) == total(&|k, _| after(k).unwrap().lamports)
            }
        };
        assert!(
            ok,
            "sigmabuffer fuzz mismatch case {case_no} [{config}]\nexpected: {expect:?}\nactual: {:?}\ndata: {:?}\nmetas: {metas:?}",
            res.raw_result,
            &data[..data.len().min(48)]
        );
    }
    eprintln!("sigmabuffer fuzz: {cases} cases, seed {seed}, outcome coverage: {outcomes:?}");
    for k in ["ok", "custom 1", "runtime err"] {
        assert!(
            outcomes.get(k).copied().unwrap_or(0) > 0 || cases < 5_000,
            "outcome {k} never generated"
        );
    }
}
