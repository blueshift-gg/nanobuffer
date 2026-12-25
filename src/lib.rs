//! Mollusk test suite for the nanobuffer sBPF assembly program
//! (src/nanobuffer/nanobuffer.s). Build first with `sbpf build`, then
//! `cargo test -- --nocapture` to also print the CU table.

#[cfg(test)]
mod examples;
#[cfg(test)]
mod fuzz;
#[cfg(test)]
mod sigma;

#[cfg(test)]
mod tests {
    use mollusk_svm::{result::InstructionResult, Mollusk};
    use solana_account::Account;
    use solana_instruction::{AccountMeta, Instruction};
    use solana_pubkey::Pubkey;

    const PROGRAM_ID: Pubkey =
        Pubkey::from_str_const("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");
    const SYSTEM_PROGRAM: Pubkey = Pubkey::new_from_array([0; 32]);
    const AUTH_LEN: usize = 32;

    const E_NOT_SIGNER: u32 = 1;
    const E_BAD_AUTHORITY: u32 = 2;
    const E_NO_NEW_AUTHORITY: u32 = 3;
    const E_OUT_OF_BOUNDS: u32 = 4;
    const E_ZERO_AUTHORITY: u32 = 5;

    /// (name, virtual_address_space_adjustments, account_data_direct_mapping)
    const RUNTIMES: [(&str, bool, bool); 3] = [
        ("mainnet (vasa + direct mapping)", true, true),
        ("vasa, no direct mapping", true, false),
        ("legacy contiguous input", false, false),
    ];

    fn mollusk(vasa: bool, direct_mapping: bool) -> Mollusk {
        let mut m = Mollusk::new(&PROGRAM_ID, "deploy/nanobuffer");
        let mut fs = *m.feature_set();
        fs.virtual_address_space_adjustments = vasa;
        fs.account_data_direct_mapping = direct_mapping;
        m.set_feature_set(fs);
        m
    }

    /// Run `f` against every runtime configuration.
    fn each_runtime(f: impl Fn(&Mollusk)) {
        for (name, vasa, dm) in RUNTIMES {
            eprintln!("  runtime: {name}");
            f(&mollusk(vasa, dm));
        }
    }

    struct Fixture {
        buffer: Pubkey,
        authority: Pubkey,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                buffer: Pubkey::new_unique(),
                authority: Pubkey::new_unique(),
            }
        }
    }

    fn rent(m: &Mollusk, len: usize) -> u64 {
        m.rent().minimum_balance(len)
    }

    fn empty_buffer(m: &Mollusk, payload_len: usize) -> Account {
        let len = AUTH_LEN + payload_len;
        Account {
            lamports: rent(m, len),
            data: vec![0; len],
            owner: PROGRAM_ID,
            executable: false,
            rent_epoch: 0,
        }
    }

    fn initialized_buffer(m: &Mollusk, authority: &Pubkey, payload_len: usize) -> Account {
        let mut acc = empty_buffer(m, payload_len);
        acc.data[..32].copy_from_slice(authority.as_ref());
        acc
    }

    fn wallet() -> Account {
        Account {
            lamports: 10_000_000_000,
            owner: SYSTEM_PROGRAM,
            ..Account::default()
        }
    }

    fn ix(data: Vec<u8>, metas: Vec<AccountMeta>) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: metas,
            data,
        }
    }

    fn metas(f: &Fixture, buffer_signer: bool, authority_signer: bool) -> Vec<AccountMeta> {
        vec![
            AccountMeta {
                pubkey: f.buffer,
                is_signer: buffer_signer,
                is_writable: true,
            },
            AccountMeta {
                pubkey: f.authority,
                is_signer: authority_signer,
                is_writable: true,
            },
        ]
    }

    // Told apart by length: empty is Close, 1-3 bytes is Assign (new authority
    // in account 2), 4+ bytes is Write ending in a u32 tag = payload offset + 32.
    fn tagged(body: &[u8], tag: u32) -> Vec<u8> {
        [body, &tag.to_le_bytes()].concat()
    }
    fn assign_ix(f: &Fixture, new_authority: &Pubkey) -> Instruction {
        let mut ms = metas(f, false, true);
        ms.push(AccountMeta::new_readonly(*new_authority, false));
        ix(vec![0], ms)
    }
    fn write_data(offset: u32, bytes: &[u8]) -> Vec<u8> {
        tagged(bytes, offset.checked_add(32).unwrap())
    }
    fn close_data() -> Vec<u8> {
        vec![]
    }

    fn run(m: &Mollusk, ix: &Instruction, accounts: &[(Pubkey, Account)]) -> InstructionResult {
        m.process_instruction(ix, accounts)
    }

    fn assert_ok(r: &InstructionResult) {
        assert!(
            r.raw_result.is_ok(),
            "expected success, got {:?}",
            r.raw_result
        );
    }

    fn assert_custom(r: &InstructionResult, code: u32) {
        assert_eq!(
            format!("{:?}", r.raw_result),
            format!("Err(Custom({code}))")
        );
    }

    fn assert_err(r: &InstructionResult) {
        assert!(r.raw_result.is_err(), "expected failure, got success");
    }

    fn account<'a>(r: &'a InstructionResult, key: &Pubkey) -> &'a Account {
        &r.resulting_accounts
            .iter()
            .find(|(k, _)| k == key)
            .unwrap()
            .1
    }

    fn pattern(len: usize, seed: u8) -> Vec<u8> {
        (0..len)
            .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
            .collect()
    }

    // ----------------------------------------------------------------- Claim

    #[test]
    fn first_write_claims_a_fresh_buffer() {
        each_runtime(|m| {
            let f = Fixture::new();
            let bytes = pattern(100, 7);
            let accounts = [(f.buffer, empty_buffer(m, 300)), (f.authority, wallet())];
            // At any offset, and without the buffer's signature: buffers can
            // live at createWithSeed addresses, which can't sign.
            let r = run(
                m,
                &ix(write_data(50, &bytes), metas(&f, false, true)),
                &accounts,
            );
            assert_ok(&r);
            let data = &account(&r, &f.buffer).data;
            assert_eq!(&data[..32], f.authority.as_ref());
            assert_eq!(&data[82..182], &bytes[..]);
            assert!(data[32..82].iter().all(|b| *b == 0) && data[182..].iter().all(|b| *b == 0));
            // Then it's theirs: someone else's write is refused.
            let other = Fixture {
                buffer: f.buffer,
                authority: Pubkey::new_unique(),
            };
            let accounts = [
                (f.buffer, account(&r, &f.buffer).clone()),
                (other.authority, wallet()),
            ];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&other, false, true)),
                    &accounts,
                ),
                E_BAD_AUTHORITY,
            );
        });
    }

    #[test]
    fn claim_exact_fit_and_empty_write() {
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [(f.buffer, empty_buffer(m, 64)), (f.authority, wallet())];
            assert_ok(&run(
                m,
                &ix(write_data(0, &pattern(64, 1)), metas(&f, false, true)),
                &accounts,
            ));

            let accounts = [(f.buffer, empty_buffer(m, 0)), (f.authority, wallet())];
            let r = run(
                m,
                &ix(write_data(0, &[]), metas(&f, false, true)),
                &accounts,
            );
            assert_ok(&r);
            assert_eq!(&account(&r, &f.buffer).data[..], f.authority.as_ref());
        });
    }

    #[test]
    fn failed_claim_leaves_the_buffer_fresh() {
        // The claim's stores roll back with the failing write.
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [(f.buffer, empty_buffer(m, 64)), (f.authority, wallet())];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &pattern(65, 0)), metas(&f, false, true)),
                    &accounts,
                ),
                E_OUT_OF_BOUNDS,
            );
            assert_custom(
                &run(m, &ix(tagged(&[1], 31), metas(&f, false, true)), &accounts),
                E_OUT_OF_BOUNDS,
            );
            let mut small = empty_buffer(m, 0);
            small.data = vec![0; 31];
            let r = run(
                m,
                &ix(write_data(0, &[]), metas(&f, false, true)),
                &[(f.buffer, small), (f.authority, wallet())],
            );
            assert_err(&r);
        });
    }

    #[test]
    fn only_an_all_zero_authority_can_be_claimed() {
        // Authorities zero in some words, even sharing the signer's leading
        // words, are someone's key: every word of the zero test matters.
        each_runtime(|m| {
            let f = Fixture::new();
            let key = f.authority.to_bytes();
            for keep in 1u8..16 {
                let mut stored = [0u8; 32];
                for w in 0..4 {
                    if keep & (1 << w) != 0 {
                        stored[w * 8..w * 8 + 8].copy_from_slice(&key[w * 8..w * 8 + 8]);
                        stored[w * 8] ^= (w != 0) as u8; // differ from the signer past word 0
                    }
                }
                let mut buffer = empty_buffer(m, 10);
                buffer.data[..32].copy_from_slice(&stored);
                let r = run(
                    m,
                    &ix(write_data(0, &[1]), metas(&f, false, true)),
                    &[(f.buffer, buffer), (f.authority, wallet())],
                );
                assert_custom(&r, E_BAD_AUTHORITY);
            }
        });
    }

    #[test]
    fn claim_requires_authority_signature() {
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [(f.buffer, empty_buffer(m, 10)), (f.authority, wallet())];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&f, false, false)),
                    &accounts,
                ),
                E_NOT_SIGNER,
            );
        });
    }

    #[test]
    fn only_writes_claim() {
        // Close and Assign need the authority, so a fresh buffer refuses them.
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [(f.buffer, empty_buffer(m, 10)), (f.authority, wallet())];
            assert_custom(
                &run(m, &ix(vec![], metas(&f, true, true)), &accounts),
                E_BAD_AUTHORITY,
            );
            let new = Pubkey::new_unique();
            let r = run(
                m,
                &assign_ix(&f, &new),
                &[
                    (f.buffer, empty_buffer(m, 10)),
                    (f.authority, wallet()),
                    (new, wallet()),
                ],
            );
            assert_custom(&r, E_BAD_AUTHORITY);
        });
    }

    #[test]
    fn signer_flags_are_checked_together() {
        each_runtime(|m| {
            let f = Fixture::new();
            // Read-only authority.
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 10)),
                (f.authority, wallet()),
            ];
            let mut ms = metas(&f, false, true);
            ms[1].is_writable = false;
            assert_custom(
                &run(m, &ix(write_data(0, &[1]), ms), &accounts),
                E_NOT_SIGNER,
            );
            // Read-only buffer on a claim: the runtime refuses the write.
            let accounts = [(f.buffer, empty_buffer(m, 10)), (f.authority, wallet())];
            let mut ms = metas(&f, false, true);
            ms[0].is_writable = false;
            assert!(run(m, &ix(write_data(0, &[1]), ms), &accounts)
                .program_result
                .is_err());
        });
    }

    #[test]
    fn empty_instruction_data_closes() {
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 10)),
                (f.authority, wallet()),
            ];
            let r = run(m, &ix(vec![], metas(&f, true, true)), &accounts);
            assert_ok(&r);
            assert_eq!(account(&r, &f.buffer).lamports, 0);
        });
    }

    // ----------------------------------------------------------------- Write

    #[test]
    fn write_at_offset() {
        each_runtime(|m| {
            let f = Fixture::new();
            let bytes = pattern(200, 3);
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 1000)),
                (f.authority, wallet()),
            ];
            let r = run(
                m,
                &ix(write_data(500, &bytes), metas(&f, false, true)),
                &accounts,
            );
            assert_ok(&r);
            let data = &account(&r, &f.buffer).data;
            assert_eq!(&data[..32], f.authority.as_ref());
            assert_eq!(&data[32 + 500..32 + 700], &bytes[..]);
            assert!(data[32..32 + 500].iter().all(|b| *b == 0));
            assert!(data[32 + 700..].iter().all(|b| *b == 0));
        });
    }

    #[test]
    fn write_exact_end_ok_one_past_end_rejected() {
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 1000)),
                (f.authority, wallet()),
            ];
            assert_ok(&run(
                m,
                &ix(write_data(900, &pattern(100, 0)), metas(&f, false, true)),
                &accounts,
            ));
            assert_ok(&run(
                m,
                &ix(write_data(1000, &[]), metas(&f, false, true)),
                &accounts,
            ));
            assert_custom(
                &run(
                    m,
                    &ix(write_data(901, &pattern(100, 0)), metas(&f, false, true)),
                    &accounts,
                ),
                E_OUT_OF_BOUNDS,
            );
            assert_custom(
                &run(
                    m,
                    &ix(write_data(1001, &[]), metas(&f, false, true)),
                    &accounts,
                ),
                E_OUT_OF_BOUNDS,
            );
            assert_custom(
                &run(
                    m,
                    &ix(tagged(&[1], u32::MAX), metas(&f, false, true)),
                    &accounts,
                ),
                E_OUT_OF_BOUNDS,
            );
            assert_custom(
                &run(
                    m,
                    &ix(tagged(&[], u32::MAX), metas(&f, false, true)),
                    &accounts,
                ),
                E_OUT_OF_BOUNDS,
            );
        });
    }

    #[test]
    fn write_tag_with_zero_low_byte() {
        // Tags 0x100, 0x10000, ... (low byte 0) are ordinary Writes.
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 70_000)),
                (f.authority, wallet()),
            ];
            for tag in [0x100u32, 0x1_0000] {
                let r = run(
                    m,
                    &ix(tagged(&[5, 6, 7], tag), metas(&f, false, true)),
                    &accounts,
                );
                assert_ok(&r);
                assert_eq!(
                    &account(&r, &f.buffer).data[tag as usize..tag as usize + 3],
                    &[5, 6, 7]
                );
                assert_eq!(&account(&r, &f.buffer).data[..32], f.authority.as_ref());
            }
        });
    }

    #[test]
    fn write_tags_below_32_are_out_of_bounds() {
        // A tag below 32 would write into the authority.
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (f.authority, wallet()),
            ];
            for tag in [0u32, 1, 2, 3, 31] {
                assert_custom(
                    &run(m, &ix(tagged(&[], tag), metas(&f, false, true)), &accounts),
                    E_OUT_OF_BOUNDS,
                );
                assert_custom(
                    &run(
                        m,
                        &ix(tagged(&[7; 32], tag), metas(&f, false, true)),
                        &accounts,
                    ),
                    E_OUT_OF_BOUNDS,
                );
            }
        });
    }

    #[test]
    fn write_requires_authority() {
        each_runtime(|m| {
            let f = Fixture::new();
            let attacker = Fixture {
                buffer: f.buffer,
                authority: Pubkey::new_unique(),
            };
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 100)),
                (attacker.authority, wallet()),
            ];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&attacker, false, true)),
                    &accounts,
                ),
                E_BAD_AUTHORITY,
            );
        });
    }

    #[test]
    fn write_requires_authority_signature() {
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 100)),
                (f.authority, wallet()),
            ];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&f, false, false)),
                    &accounts,
                ),
                E_NOT_SIGNER,
            );
        });
    }

    #[test]
    fn fewer_than_two_accounts_rejected() {
        // With fewer than two accounts the authority pointer is read past the
        // end of the input region and must fault, never parse instruction data
        // (which here even carries the real authority's key) as an account.
        each_runtime(|m| {
            let f = Fixture::new();
            let buffer = initialized_buffer(m, &f.authority, 100);
            let data = write_data(0, f.authority.as_ref());
            let one = ix(data.clone(), vec![AccountMeta::new(f.buffer, false)]);
            assert_err(&run(m, &one, &[(f.buffer, buffer.clone())]));
            let none = ix(data, vec![]);
            assert_err(&run(m, &none, &[]));
        });
    }

    #[test]
    fn extra_accounts_are_ignored() {
        each_runtime(|m| {
            let f = Fixture::new();
            let extra = Pubkey::new_unique();
            let mut metas = metas(&f, false, true);
            metas.push(AccountMeta::new_readonly(extra, false));
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 100)),
                (f.authority, wallet()),
                (extra, wallet()),
            ];
            let r = run(m, &ix(write_data(10, &[9, 9]), metas), &accounts);
            assert_ok(&r);
            assert_eq!(&account(&r, &f.buffer).data[42..44], &[9, 9]);
        });
    }

    #[test]
    fn duplicate_authority_account_is_parsed_correctly() {
        // Authority == buffer key (a dup). Only valid when the buffer key is
        // the stored authority and it signed.
        each_runtime(|m| {
            let f = Fixture::new();
            let dup = Fixture {
                buffer: f.buffer,
                authority: f.buffer,
            };
            // Buffer's authority is someone else: must fail.
            let accounts = [(f.buffer, initialized_buffer(m, &f.authority, 100))];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&dup, true, true)),
                    &accounts,
                ),
                E_BAD_AUTHORITY,
            );
            // Not signed: must fail.
            let accounts = [(f.buffer, initialized_buffer(m, &f.buffer, 100))];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&dup, false, false)),
                    &accounts,
                ),
                E_NOT_SIGNER,
            );
            // Self-authority + signed: legitimate.
            assert_ok(&run(
                m,
                &ix(write_data(0, &[1]), metas(&dup, true, true)),
                &accounts,
            ));
            // Close onto itself must not mint or burn lamports.
            assert_err(&run(
                m,
                &ix(close_data(), metas(&dup, true, true)),
                &accounts,
            ));
        });
    }

    #[test]
    fn write_to_foreign_or_readonly_account_fails() {
        each_runtime(|m| {
            let f = Fixture::new();
            let mut foreign = initialized_buffer(m, &f.authority, 100);
            foreign.owner = Pubkey::new_unique();
            assert_err(&run(
                m,
                &ix(write_data(0, &[1]), metas(&f, false, true)),
                &[(f.buffer, foreign), (f.authority, wallet())],
            ));

            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 100)),
                (f.authority, wallet()),
            ];
            let mut ro = metas(&f, false, true);
            ro[0].is_writable = false;
            assert_err(&run(m, &ix(write_data(0, &[1]), ro), &accounts));
        });
    }

    #[test]
    fn large_instruction_data() {
        // txv1 (4096 byte transactions) and beyond: payloads larger than the
        // 10 KiB realloc padding must still land exactly where requested.
        each_runtime(|m| {
            let f = Fixture::new();
            let size = 200_000;
            for (offset, len) in [
                (0u32, 4_000usize),
                (12_345, 20_000),
                (size as u32 - 65_000, 65_000),
            ] {
                let bytes = pattern(len, offset as u8);
                let accounts = [
                    (f.buffer, initialized_buffer(m, &f.authority, size)),
                    (f.authority, wallet()),
                ];
                let r = run(
                    m,
                    &ix(write_data(offset, &bytes), metas(&f, false, true)),
                    &accounts,
                );
                assert_ok(&r);
                let data = &account(&r, &f.buffer).data;
                let start = 32 + offset as usize;
                assert_eq!(&data[start..start + len], &bytes[..]);
                assert!(data[32..start].iter().all(|b| *b == 0));
                assert!(data[start + len..].iter().all(|b| *b == 0));
            }
            let payload = pattern(20_000, 5);
            let accounts = [(f.buffer, empty_buffer(m, 20_000)), (f.authority, wallet())];
            let r = run(
                m,
                &ix(write_data(0, &payload), metas(&f, false, true)),
                &accounts,
            );
            assert_ok(&r);
            assert_eq!(&account(&r, &f.buffer).data[32..], &payload[..]);
            let accounts = [(f.buffer, empty_buffer(m, 19_999)), (f.authority, wallet())];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &payload), metas(&f, false, true)),
                    &accounts,
                ),
                E_OUT_OF_BOUNDS,
            );
        });
    }

    // ---------------------------------------------------------------- Assign

    #[test]
    fn assign_transfers_authority() {
        each_runtime(|m| {
            let f = Fixture::new();
            let new_authority = Pubkey::new_unique();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (f.authority, wallet()),
                (new_authority, wallet()),
            ];
            let r = run(m, &assign_ix(&f, &new_authority), &accounts);
            assert_ok(&r);
            let buffer = account(&r, &f.buffer).clone();
            assert_eq!(&buffer.data[..32], new_authority.as_ref());
            assert_eq!(&buffer.data[32..], &[0; 50]);

            // Old authority is locked out, new one works.
            let accounts = [(f.buffer, buffer.clone()), (f.authority, wallet())];
            assert_custom(
                &run(
                    m,
                    &ix(write_data(0, &[1]), metas(&f, false, true)),
                    &accounts,
                ),
                E_BAD_AUTHORITY,
            );
            let g = Fixture {
                buffer: f.buffer,
                authority: new_authority,
            };
            let accounts = [(f.buffer, buffer), (new_authority, wallet())];
            assert_ok(&run(
                m,
                &ix(write_data(0, &[1]), metas(&g, false, true)),
                &accounts,
            ));
        });
    }

    #[test]
    fn assign_is_any_one_to_three_bytes() {
        each_runtime(|m| {
            let f = Fixture::new();
            let new = Pubkey::new_unique();
            for data in [
                vec![0u8],
                vec![1],
                vec![0xff],
                vec![0, 0],
                vec![0xff, 0xff],
                vec![0, 0, 0],
                vec![1, 2, 0xff],
            ] {
                let mut i = assign_ix(&f, &new);
                i.data = data;
                let r = run(
                    m,
                    &i,
                    &[
                        (f.buffer, initialized_buffer(m, &f.authority, 5)),
                        (f.authority, wallet()),
                        (new, wallet()),
                    ],
                );
                assert_ok(&r);
                assert_eq!(&account(&r, &f.buffer).data[..32], new.as_ref());
            }
        });
    }

    #[test]
    fn assign_to_duplicate_accounts() {
        each_runtime(|m| {
            let f = Fixture::new();
            // To yourself: no change.
            let r = run(
                m,
                &assign_ix(&f, &f.authority),
                &[
                    (f.buffer, initialized_buffer(m, &f.authority, 5)),
                    (f.authority, wallet()),
                ],
            );
            assert_ok(&r);
            assert_eq!(&account(&r, &f.buffer).data[..32], f.authority.as_ref());
            // To the buffer's own address.
            let r = run(
                m,
                &assign_ix(&f, &f.buffer),
                &[
                    (f.buffer, initialized_buffer(m, &f.authority, 5)),
                    (f.authority, wallet()),
                ],
            );
            assert_ok(&r);
            assert_eq!(&account(&r, &f.buffer).data[..32], f.buffer.as_ref());
        });
    }

    #[test]
    fn assign_rejects_zero_authority() {
        // A zero authority would let anyone's next Write claim the buffer.
        each_runtime(|m| {
            let f = Fixture::new();
            let zero = Pubkey::new_from_array([0; 32]);
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (f.authority, wallet()),
                (zero, wallet()),
            ];
            assert_custom(&run(m, &assign_ix(&f, &zero), &accounts), E_ZERO_AUTHORITY);
        });
    }

    #[test]
    fn assign_accepts_keys_zero_in_some_words() {
        each_runtime(|m| {
            let f = Fixture::new();
            for keep in 1u8..15 {
                let mut key = Pubkey::new_unique().to_bytes();
                for w in 0..4 {
                    if keep & (1 << w) == 0 {
                        key[w * 8..w * 8 + 8].fill(0);
                    }
                }
                let new = Pubkey::new_from_array(key);
                let accounts = [
                    (f.buffer, initialized_buffer(m, &f.authority, 5)),
                    (f.authority, wallet()),
                    (new, wallet()),
                ];
                let r = run(m, &assign_ix(&f, &new), &accounts);
                assert_ok(&r);
                assert_eq!(&account(&r, &f.buffer).data[..32], new.as_ref());
            }
        });
    }

    #[test]
    fn assign_requires_new_authority_account() {
        each_runtime(|m| {
            let f = Fixture::new();
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (f.authority, wallet()),
            ];
            assert_custom(
                &run(m, &ix(vec![0], metas(&f, false, true)), &accounts),
                E_NO_NEW_AUTHORITY,
            );
        });
    }

    #[test]
    fn assign_requires_authority() {
        each_runtime(|m| {
            let f = Fixture::new();
            let attacker = Fixture {
                buffer: f.buffer,
                authority: Pubkey::new_unique(),
            };
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (attacker.authority, wallet()),
            ];
            assert_custom(
                &run(m, &assign_ix(&attacker, &attacker.authority), &accounts),
                E_BAD_AUTHORITY,
            );
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (f.authority, wallet()),
                (attacker.authority, wallet()),
            ];
            let mut i = assign_ix(&f, &attacker.authority);
            i.accounts[1].is_signer = false;
            assert_custom(&run(m, &i, &accounts), E_NOT_SIGNER);
        });
    }

    // ----------------------------------------------------------------- Close

    #[test]
    fn close_returns_lamports() {
        each_runtime(|m| {
            let f = Fixture::new();
            let buffer = initialized_buffer(m, &f.authority, 500);
            let buffer_lamports = buffer.lamports;
            let accounts = [(f.buffer, buffer), (f.authority, wallet())];
            let r = run(m, &ix(close_data(), metas(&f, false, true)), &accounts);
            assert_ok(&r);
            // Only the lamports move; the runtime deletes the empty account
            // when the transaction ends.
            let b = account(&r, &f.buffer);
            assert_eq!(b.lamports, 0);
            assert_eq!(b.data.len(), 32 + 500);
            assert_eq!(b.owner, PROGRAM_ID);
            assert_eq!(
                account(&r, &f.authority).lamports,
                wallet().lamports + buffer_lamports
            );
        });
    }

    #[test]
    fn close_requires_authority() {
        each_runtime(|m| {
            let f = Fixture::new();
            let attacker = Fixture {
                buffer: f.buffer,
                authority: Pubkey::new_unique(),
            };
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (attacker.authority, wallet()),
            ];
            assert_custom(
                &run(
                    m,
                    &ix(close_data(), metas(&attacker, false, true)),
                    &accounts,
                ),
                E_BAD_AUTHORITY,
            );
            let accounts = [
                (f.buffer, initialized_buffer(m, &f.authority, 50)),
                (f.authority, wallet()),
            ];
            // An uninitialized buffer has no authority to match.
            let fresh = [(f.buffer, empty_buffer(m, 50)), (f.authority, wallet())];
            assert_custom(
                &run(m, &ix(close_data(), metas(&f, false, true)), &fresh),
                E_BAD_AUTHORITY,
            );
            assert_custom(
                &run(m, &ix(close_data(), metas(&f, false, false)), &accounts),
                E_NOT_SIGNER,
            );
        });
    }

    // ------------------------------------------------------------------- CUs

    #[test]
    fn compute_units() {
        let m = mollusk(true, true);
        let f = Fixture::new();
        let size = 100_000;
        let cu = |name: &str, ix: Instruction, accounts: &[(Pubkey, Account)]| {
            let r = run(&m, &ix, accounts);
            assert_ok(&r);
            eprintln!("  {name:<28} {:>4} CU", r.compute_units_consumed);
            r.compute_units_consumed
        };
        let with = |buffer: Account| [(f.buffer, buffer), (f.authority, wallet())];
        eprintln!("nanobuffer compute units:");
        let claim = cu(
            "claim + write (1 KB)",
            ix(write_data(10, &pattern(1_000, 0)), metas(&f, false, true)),
            &with(empty_buffer(&m, size)),
        );
        let w1 = cu(
            "write (1 KB, legacy tx)",
            ix(write_data(10, &pattern(1_024, 0)), metas(&f, false, true)),
            &with(initialized_buffer(&m, &f.authority, size)),
        );
        let w4 = cu(
            "write (4 KB, txv1)",
            ix(write_data(10, &pattern(4_000, 0)), metas(&f, false, true)),
            &with(initialized_buffer(&m, &f.authority, size)),
        );
        cu(
            "write (64 KB)",
            ix(write_data(10, &pattern(65_000, 0)), metas(&f, false, true)),
            &with(initialized_buffer(&m, &f.authority, size)),
        );
        let new = Pubkey::new_unique();
        let assign = cu(
            "assign",
            assign_ix(&f, &new),
            &[
                (f.buffer, initialized_buffer(&m, &f.authority, size)),
                (f.authority, wallet()),
                (new, wallet()),
            ],
        );
        let close = cu(
            "close",
            ix(close_data(), metas(&f, false, true)),
            &with(initialized_buffer(&m, &f.authority, size)),
        );
        // 31 instructions + sol_memcpy_ (max(10, n / 250)).
        assert_eq!(w1, 31 + 10);
        assert_eq!(w4, 31 + 16);
        // Pinned: the TS SDK's COMPUTE_UNITS requests these exact limits.
        // A claim is dispatched from the first authority word that mismatches
        // the (zero) stored authority: +3 per leading zero word of the key.
        assert_ne!(&f.authority.as_ref()[..8], &[0u8; 8]);
        assert_eq!(claim, CLAIM + 10);
        assert_eq!(assign, ASSIGN);
        assert_eq!(close, CLOSE);
        for zero_words in 1..4 {
            let mut key = Pubkey::new_unique().to_bytes();
            key[..8 * zero_words].fill(0);
            let g = Fixture {
                buffer: Pubkey::new_unique(),
                authority: Pubkey::new_from_array(key),
            };
            let r = run(
                &m,
                &ix(write_data(10, &pattern(1_000, 0)), metas(&g, false, true)),
                &[(g.buffer, empty_buffer(&m, size)), (g.authority, wallet())],
            );
            assert_ok(&r);
            assert_eq!(r.compute_units_consumed, CLAIM + 3 * zero_words as u64 + 10);
        }
    }
    const CLAIM: u64 = 39;
    const ASSIGN: u64 = 40;
    const CLOSE: u64 = 29;
}
