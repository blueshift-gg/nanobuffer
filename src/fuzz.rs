//! Differential fuzzing: a reference model of the nanobuffer spec is checked
//! against the real program on random, edge-biased inputs under every runtime
//! layout.
//!
//!   FUZZ_CASES=1000000 FUZZ_SEED=42 cargo test --release fuzz -- --nocapture
//!
//! The model mirrors the order of checks, so the exact error code must match.
//! Instructions are told apart by data length: empty is Close, 1-3 bytes is
//! Assign (new authority in account 2), 4+ bytes is Write ending in a u32 tag
//! of at least 32. A Write to a zero authority claims it.
//! Where the runtime (not the program) decides, the model only requires
//! failure, or "no change or failure" for no-op stores to foreign accounts.

use mollusk_svm::Mollusk;
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

const SYSTEM: Pubkey = Pubkey::new_from_array([0; 32]);

/// 32 bytes where a random subset of the four 8-byte words is zero (but not
/// all of them), so every word of a 32-byte compare or zero test matters.
pub(crate) fn partially_zero(r: &mut Rng) -> [u8; 32] {
    let mut k: [u8; 32] = r.bytes(32).try_into().unwrap();
    let keep = 1 + r.below(14) as usize; // non-empty, non-full word mask
    for w in 0..4 {
        if keep & (1 << w) == 0 {
            k[w * 8..w * 8 + 8].fill(0);
        } else if k[w * 8..w * 8 + 8].iter().all(|b| *b == 0) {
            k[w * 8] = 1;
        }
    }
    k
}

pub(crate) struct Rng(pub(crate) u64);
impl Rng {
    pub(crate) fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    pub(crate) fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    pub(crate) fn chance(&mut self, pct: u64) -> bool {
        self.below(100) < pct
    }
    pub(crate) fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len() as u64) as usize]
    }
    pub(crate) fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next() as u8).collect()
    }
}

#[derive(Debug)]
enum Expect {
    Ok {
        buffer: Account,
        authority: Account,
    },
    Custom(u32),
    Err,
    /// No-op store to an account the program can't modify: runtime may accept
    /// (nothing changed) or reject.
    UnchangedOrErr,
    /// Buffer shorter than 32 bytes: reading the authority runs past its data.
    /// Layouts that fault there fail; the legacy layout reads zero padding.
    /// Either way the program must fail, or do exactly what `0` says.
    FailOr(Box<Expect>),
}

/// Store `bytes` at `start`, dropping what falls past the end of the data
/// (stores into the realloc padding are discarded by the legacy layout).
pub(crate) fn store(data: &mut [u8], start: usize, bytes: &[u8]) {
    if start < data.len() {
        let end = (start + bytes.len()).min(data.len());
        data[start..end].copy_from_slice(&bytes[..end - start]);
    }
}

#[derive(Clone, Debug)]
struct Case {
    program_id: Pubkey,
    metas: Vec<AccountMeta>,
    accounts: Vec<(Pubkey, Account)>,
    data: Vec<u8>,
}

pub(crate) fn flags_of(metas: &[AccountMeta], key: &Pubkey) -> (bool, bool) {
    // Privileges are per key: a key is a signer / writable if any meta says so.
    metas
        .iter()
        .filter(|m| &m.pubkey == key)
        .fold((false, false), |(s, w), m| {
            (s || m.is_signer, w || m.is_writable)
        })
}

fn model(c: &Case) -> Expect {
    let e = model_inner(c);
    let short = c.metas.len() >= 2 && {
        let b = &c.metas[0].pubkey;
        c.accounts
            .iter()
            .find(|(k, _)| k == b)
            .unwrap()
            .1
            .data
            .len()
            < 32
    };
    match e {
        // Every instruction reads the stored authority before anything else
        // of the buffer, so only the authority's flag check can come first.
        Expect::Err | Expect::Custom(1) => e,
        e if short => Expect::FailOr(Box::new(e)),
        e => e,
    }
}

fn model_inner(c: &Case) -> Expect {
    if c.metas.len() < 2 {
        return Expect::Err;
    }
    let get = |k: &Pubkey| {
        c.accounts
            .iter()
            .find(|(key, _)| key == k)
            .unwrap()
            .1
            .clone()
    };
    let bkey = c.metas[0].pubkey;
    let akey = c.metas[1].pubkey;
    let buf = get(&bkey);
    let auth = get(&akey);
    let (_, b_writable) = flags_of(&c.metas, &bkey);
    let (a_signer, a_writable) = flags_of(&c.metas, &akey);
    let blen = buf.data.len() as i64;
    let len = c.data.len();

    if !(a_signer && a_writable && !auth.executable) {
        return Expect::Custom(1);
    }
    // Can the program actually modify the buffer's data / lamports?
    let modifiable = buf.owner == c.program_id && b_writable && !buf.executable;
    // Authority bytes as read: data, then zero padding past its end.
    let mut stored = [0u8; 32];
    store(&mut stored, 0, &buf.data[..buf.data.len().min(32)]);
    let authorized = stored == akey.to_bytes();
    let finish = |nb: Account| {
        if akey == bkey {
            Expect::Ok {
                authority: nb.clone(),
                buffer: nb,
            }
        } else {
            Expect::Ok {
                authority: auth.clone(),
                buffer: nb,
            }
        }
    };
    // The buffer after a store, if the program may make it; a no-op store to
    // an account it can't modify may or may not be accepted by the runtime.
    let stored_ok = |nb: Account| {
        if modifiable {
            finish(nb)
        } else if nb.data == buf.data {
            Expect::UnchangedOrErr
        } else {
            Expect::Err
        }
    };

    if !authorized {
        // Only a Write can claim, and only a zero authority.
        if len < 4 || stored != [0; 32] {
            return Expect::Custom(2);
        }
        if !modifiable {
            // The claim stores the key before any later check, into an
            // account the program can't modify: always a failure.
            return Expect::Err;
        }
    }
    if len >= 4 {
        let tag = u32::from_le_bytes(c.data[len - 4..].try_into().unwrap());
        let n = (len - 4) as i64;
        if tag < 32 || tag as i64 + n > blen {
            return Expect::Custom(4);
        }
        let mut nb = buf.clone();
        if !authorized {
            store(&mut nb.data, 0, akey.as_ref()); // claim
        }
        store(&mut nb.data, tag as usize, &c.data[..len - 4]);
        return stored_ok(nb);
    }
    if len == 0 {
        if akey == bkey || !modifiable {
            // Duplicate would mint lamports; foreign buffer can't be debited.
            return Expect::Err;
        }
        let mut na = auth.clone();
        na.lamports += buf.lamports;
        let mut nb = buf.clone();
        nb.lamports = 0; // only lamports move
        return Expect::Ok {
            buffer: nb,
            authority: na,
        };
    }
    // Assign: 1 to 3 bytes.
    if c.metas.len() < 3 {
        return Expect::Custom(3);
    }
    let new = c.metas[2].pubkey;
    if new.to_bytes() == [0; 32] {
        // Assign stores before its zero check (an error rolls the stores
        // back), so a foreign buffer may fault on the store first.
        return if modifiable {
            Expect::Custom(5)
        } else {
            Expect::Err
        };
    }
    let mut nb = buf.clone();
    store(&mut nb.data, 0, new.as_ref());
    stored_ok(nb)
}

fn gen_case(r: &mut Rng, program_id: Pubkey, rent: impl Fn(usize) -> u64) -> Case {
    let b = Pubkey::new_unique();
    // Authority keys that end in zeros let a buffer shorter than 32 bytes
    // "contain" the authority when the zero padding is read past its end.
    let mut a_bytes = Pubkey::new_unique().to_bytes();
    let zero_tail = r.chance(10);
    if zero_tail {
        let z = 1 + r.below(16) as usize;
        a_bytes[32 - z..].fill(0);
    }
    let a = Pubkey::new_from_array(a_bytes);
    // Attacker: unrelated, or a near-collision differing from the authority in
    // a single byte of one 8-byte word.
    let x = if r.chance(40) {
        let mut k = a_bytes;
        let i = r.below(32) as usize;
        k[i] ^= 1 + r.below(255) as u8;
        Pubkey::new_from_array(k)
    } else {
        Pubkey::new_unique()
    };
    let other_owner = Pubkey::new_unique();
    let zero = Pubkey::new_from_array([0; 32]);

    // Buffer.
    let blen = match r.below(8) {
        0 => r.pick(&[0usize, 1, 31, 32, 33]),
        1 => 32 + r.below(8) as usize,
        2 => 32 + r.below(64) as usize,
        3 => 32 + r.below(2_000) as usize,
        4 => 32 + r.below(25_000) as usize,
        _ => 32 + r.below(300) as usize,
    };
    let blen = if zero_tail && r.chance(50) {
        16 + r.below(16) as usize
    } else {
        blen
    };
    let mut bdata = if r.chance(20) {
        r.bytes(blen)
    } else {
        vec![0; blen]
    };
    if blen < 32 && zero_tail {
        bdata.copy_from_slice(&a_bytes[..blen]);
    }
    if blen >= 32 {
        let auth_bytes: Vec<u8> = match r.below(11) {
            10 => partially_zero(r).to_vec(),
            0..=5 => a.to_bytes().to_vec(),
            6 | 7 => vec![0; 32],
            8 => x.to_bytes().to_vec(),
            _ => b.to_bytes().to_vec(), // self-authority
        };
        bdata[..32].copy_from_slice(&auth_bytes);
    }
    let bowner = match r.below(10) {
        0 => SYSTEM,
        1 => other_owner,
        _ => program_id,
    };
    // Only loaders can mark accounts executable, so a nanobuffer-owned account
    // can never be executable; executable buffers are foreign-owned.
    let executable = bowner != program_id && r.chance(10);
    let buffer = Account {
        lamports: rent(blen) + r.below(1_000),
        data: bdata,
        owner: bowner,
        executable,
        rent_epoch: 0,
    };

    // Authority (sometimes carries data, sometimes executable).
    let alen = if r.chance(15) {
        r.below(500) as usize
    } else {
        0
    };
    let authority = Account {
        lamports: rent(alen) + r.below(1 << 40),
        data: r.bytes(alen),
        owner: if alen > 0 { other_owner } else { SYSTEM },
        executable: r.chance(2),
        rent_epoch: 0,
    };
    let attacker = Account {
        lamports: r.below(1 << 40) + rent(0),
        data: vec![],
        owner: SYSTEM,
        executable: false,
        rent_epoch: 0,
    };

    // Account list: count 0..3, keys may repeat.
    let count = r.pick(&[0usize, 1, 2, 2, 2, 2, 2, 2, 3, 3]);
    let first = if r.chance(95) { b } else { r.pick(&[a, x]) };
    let pool = [b, a, a, x, x];
    let mut metas = Vec::new();
    for i in 0..count {
        let key = match i {
            0 => first,
            1 => r.pick(&pool),
            _ => r.pick(&pool),
        };
        metas.push(AccountMeta {
            pubkey: key,
            is_signer: r.chance(75),
            is_writable: r.chance(85),
        });
    }
    // Half the time, shape a well-formed transaction so success paths and
    // boundaries get as much coverage as the rejections.
    let mut buffer = buffer;
    if r.chance(50) {
        metas = vec![
            AccountMeta {
                pubkey: b,
                is_signer: r.chance(50),
                is_writable: true,
            },
            AccountMeta {
                pubkey: a,
                is_signer: true,
                is_writable: true,
            },
        ];
        if r.chance(40) {
            // Account 2: the new authority for Assign, ignored otherwise.
            let new = match r.below(6) {
                0 => zero,
                1 => a,
                2 => b,
                _ => x,
            };
            metas.push(AccountMeta {
                pubkey: new,
                is_signer: r.chance(50),
                is_writable: r.chance(50),
            });
        }
        buffer.owner = program_id;
        buffer.executable = false;
        if buffer.data.len() >= 32 && r.chance(70) {
            buffer.data[..32].copy_from_slice(a.as_ref());
        }
    }
    let mut accounts = vec![
        (b, buffer.clone()),
        (a, authority),
        (x, attacker.clone()),
        (zero, attacker),
    ];
    accounts.retain(|(k, _)| metas.iter().any(|m| &m.pubkey == k));

    // Instruction data, mostly well-formed-ish around the boundaries.
    let tagged = |body: &[u8], tag: u32| [body, &tag.to_le_bytes()[..]].concat();
    let cap = blen.saturating_sub(32) as i64;
    let data = match r.below(8) {
        0..=3 => {
            let n = match r.below(4) {
                0 => 0,
                1 => r.below(cap as u64 + 2) as usize,
                _ => r.below(1_200) as usize,
            };
            // tag = 32 + payload offset; also tags below 32 and overflow attempts.
            let tag: u32 = match r.below(8) {
                0 => 32,
                1 => (blen as i64 - n as i64).max(32) as u32, // exact fit
                2 => (blen as i64 - n as i64 + 1).max(32) as u32, // one past the end
                3 => u32::MAX - r.below(4) as u32,
                4 => r.next() as u32,
                5 => r.below(32) as u32,         // into the authority
                6 => (r.below(256) as u32) << 8, // low byte 0
                _ => 32 + r.below(cap as u64 + 1) as u32,
            };
            tagged(&r.bytes(n), tag)
        }
        4 | 6 => {
            // Assign: 1 to 3 bytes of any value.
            let n = 1 + r.below(3) as usize;
            if r.chance(30) {
                vec![0; n]
            } else {
                r.bytes(n)
            }
        }
        5 => vec![], // Close
        _ => {
            let n = r.below(40) as usize;
            tagged(
                &r.bytes(n),
                r.pick(&[0u32, 1, 2, 3, 4, 31, 32, 33, 0x100, 0xff, u32::MAX]),
            )
        }
    };
    Case {
        program_id,
        metas,
        accounts,
        data,
    }
}

fn check(m: &Mollusk, c: &Case, case_no: u64, config: &str) {
    let ix = Instruction {
        program_id: c.program_id,
        accounts: c.metas.clone(),
        data: c.data.clone(),
    };
    let r = m.process_instruction(&ix, &c.accounts);
    let expect = match model(c) {
        Expect::FailOr(_) if r.raw_result.is_err() => return,
        Expect::FailOr(inner) => *inner,
        e => e,
    };
    let fail = |why: &str| {
        panic!(
            "fuzz mismatch ({why}) case {case_no} [{config}]\nexpected: {expect:?}\nactual: {:?}\ndata ({} bytes): {:?}\nmetas: {:?}\naccounts: {:?}",
            r.raw_result,
            c.data.len(),
            &c.data[..c.data.len().min(48)],
            c.metas,
            c.accounts.iter().map(|(k, a)| (k, a.owner, a.data.len(), a.lamports, a.executable)).collect::<Vec<_>>()
        )
    };
    let get = |k: &Pubkey| {
        r.resulting_accounts
            .iter()
            .find(|(key, _)| key == k)
            .map(|(_, a)| a.clone())
    };
    match &expect {
        Expect::Custom(code) => {
            if format!("{:?}", r.raw_result) != format!("Err(Custom({code}))") {
                fail("error code");
            }
        }
        Expect::Err => {
            if r.raw_result.is_ok() {
                fail("expected failure");
            }
        }
        Expect::UnchangedOrErr => {
            if r.raw_result.is_ok() {
                for (k, before) in &c.accounts {
                    if get(k).as_ref() != Some(before) {
                        fail("no-op store changed state");
                    }
                }
            }
        }
        Expect::FailOr(_) => unreachable!(),
        Expect::Ok { buffer, authority } => {
            if r.raw_result.is_err() {
                fail("expected success");
            }
            let (bk, ak) = (c.metas[0].pubkey, c.metas[1].pubkey);
            if get(&bk).as_ref() != Some(buffer) {
                fail("buffer state");
            }
            if get(&ak).as_ref() != Some(authority) {
                fail("authority state");
            }
            for (k, before) in &c.accounts {
                if *k != bk && *k != ak && get(k).as_ref() != Some(before) {
                    fail("unrelated account changed");
                }
            }
            let total = |accs: &[(Pubkey, Account)]| {
                accs.iter().map(|(_, a)| a.lamports as u128).sum::<u128>()
            };
            let after: Vec<_> = c
                .accounts
                .iter()
                .map(|(k, _)| (*k, get(k).unwrap()))
                .collect();
            if total(&c.accounts) != total(&after) {
                fail("lamports not conserved");
            }
        }
    }
}

#[test]
fn fuzz_against_reference_model() {
    let cases: u64 = std::env::var("FUZZ_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30_000);
    let seed: u64 = std::env::var("FUZZ_SEED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0xc4ad);
    // Program ids whose first byte is 0..3 route empty instruction data into
    // each instruction; plus the real one.
    let mut ids = vec![Pubkey::from_str_const(
        "Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f",
    )];
    for first in 0u8..4 {
        let mut k = [0x5a; 32];
        k[0] = first;
        ids.push(Pubkey::new_from_array(k));
    }
    let configs = [
        ("vasa+dm", true, true),
        ("vasa", true, false),
        ("legacy", false, false),
    ];
    let mut ms = Vec::new();
    for (name, vasa, dm) in configs {
        for id in &ids {
            let mut m = Mollusk::new(id, "deploy/nanobuffer");
            let mut fs = *m.feature_set();
            fs.virtual_address_space_adjustments = vasa;
            fs.account_data_direct_mapping = dm;
            m.set_feature_set(fs);
            ms.push((name, *id, m));
        }
    }
    let mut r = Rng(seed);
    let mut outcomes = std::collections::BTreeMap::<String, u64>::new();
    for i in 0..cases {
        let (name, id, m) = &ms[r.below(ms.len() as u64) as usize];
        let rent = |n: usize| m.rent().minimum_balance(n);
        let c = gen_case(&mut r, *id, rent);
        let label = match model(&c) {
            Expect::Ok { .. } => "ok".to_string(),
            Expect::Custom(n) => format!("custom {n}"),
            Expect::Err => "runtime err".into(),
            Expect::UnchangedOrErr => "noop-or-err".into(),
            Expect::FailOr(_) => "short-buffer".into(),
        };
        *outcomes.entry(label).or_default() += 1;
        check(m, &c, i, name);
    }
    eprintln!("fuzz: {cases} cases, seed {seed}, outcome coverage: {outcomes:?}");
    // Every outcome class must actually be exercised.
    for k in [
        "ok",
        "custom 1",
        "custom 2",
        "custom 3",
        "custom 4",
        "custom 5",
        "runtime err",
    ] {
        assert!(
            outcomes.get(k).copied().unwrap_or(0) > 0 || cases < 5_000,
            "outcome {k} never generated"
        );
    }
}
