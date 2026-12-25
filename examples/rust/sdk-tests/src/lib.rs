//! Not an example: a test program that drives every item of the `nanobuffer`
//! crate, for `cargo test examples`.
//!
//! Accounts: [buffer, authority, program]. Data: an op byte, then
//!   1 nano write [offset u32][bytes]   2 nano close
//!   3 sigma write [offset u32][bytes]   4 sigma close
//!   6 nano assign (new authority: account 3)
//!   8 nano parse: authority is account 1, data == [expected]
//!   9 sigma read: data == [expected]   10 read_any: data == [expected]
//!   11 read by account 1: data == [expected]
//!   12 read_frozen under this program's PDA (account 1): data == [expected]
//!   14 argument from [buffer, account 1]: data == [expected]
//!   13 [bump]: assign the buffer from the PDA (account 1) to account 3
#![no_std]
use nanobuffer::{sigma, Assign, Close, Write};
use pinocchio::{
    cpi::{Seed, Signer},
    entrypoint,
    error::ProgramError,
    nostd_panic_handler, AccountView, Address, ProgramResult,
};
use solana_address::address;

entrypoint!(process);
nostd_panic_handler!();

const MY_SIGMABUFFER: Address = address!("MySigmaProgram11111111111111111111111111111");

/// `[offset u32][bytes]` from the instruction.
fn at(data: &[u8]) -> Result<(u32, &[u8]), ProgramError> {
    let (offset, bytes) = data
        .split_at_checked(4)
        .ok_or(ProgramError::InvalidInstructionData)?;
    Ok((u32::from_le_bytes(offset.try_into().unwrap()), bytes))
}

fn expect(data: &[u8], expected: &[u8]) -> ProgramResult {
    if data == expected {
        Ok(())
    } else {
        Err(ProgramError::InvalidAccountData)
    }
}

pub fn process(_program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [buffer, authority, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (op, rest) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let program = &MY_SIGMABUFFER;
    #[rustfmt::skip]
    let result = match op {
        1 => { let (offset, bytes) = at(rest)?; Write { buffer, authority, offset, bytes }.invoke() }
        2 => Close { buffer, authority }.invoke(),
        3 => { let (offset, bytes) = at(rest)?; sigma::Write { program, buffer, authority, offset, bytes }.invoke() }
        4 => sigma::Close { program, buffer, authority }.invoke(),
        6 => {
            let new_authority = accounts.get(3).ok_or(ProgramError::NotEnoughAccountKeys)?;
            Assign { buffer, authority, new_authority }.invoke()
        }
        // The path an Anchor program takes: owner and bytes, no AccountView.
        8 => {
            let bytes = buffer.try_borrow()?;
            let (key, data) = nanobuffer::parse(&buffer.owner(), &bytes)?;
            expect(data, rest).and(expect(key.as_ref(), authority.address().as_ref()))
        }
        9 => expect(&sigma::read(buffer, program)?, rest),
        10 => expect(&nanobuffer::read_any(buffer)?, rest),
        11 => {
            let signer = authority;
            let proof = nanobuffer::read(buffer, signer)?;
            expect(&proof, rest)
        }
        12 => {
            let holder = authority;
            let proof = nanobuffer::read_frozen(buffer, holder.address())?;
            expect(&proof, rest)
        }
        13 => {
            let uploader = accounts.get(3).ok_or(ProgramError::NotEnoughAccountKeys)?;
            let (holder, bump) = (authority, rest);
            let seeds = [Seed::from(b"hold".as_slice()), Seed::from(bump)];
            Assign { buffer, authority: holder, new_authority: uploader }.invoke_signed(&[Signer::from(&seeds)])
        }
        14 => {
            let proof = nanobuffer::argument(&[], &accounts[..2])?;
            expect(&proof, rest)
        }
        _ => Err(ProgramError::InvalidInstructionData),
    };
    result
}
