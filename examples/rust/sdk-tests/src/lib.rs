//! Not an example: a test program that drives every item of the `nanobuffer`
//! crate, for `cargo test examples`.
//!
//! Accounts: [buffer, authority, program]. Data: an op byte, then
//!   1 nano write [offset u32][bytes]   2 nano close
//!   3 sigma write [offset u32][bytes]   4 sigma close
//!   6 nano assign (new authority: account 3)
//!   8 nano parse: authority is account 1, data == [expected]
//!   9 sigma read: data == [expected]   10 read: data == [expected]
//!   11 read by account 1: data == [expected]
//!   12 read_frozen under this program's PDA (account 1): data == [expected]
//!   14 Data from [buffer]          : data == [expected]
//!   13 [bump]: assign the buffer from the PDA (account 1) to account 3
#![no_std]
use nanobuffer::{Data, NanoBuffer};
use pinocchio::{
    cpi::{Seed, Signer},
    entrypoint,
    error::ProgramError,
    nostd_panic_handler, AccountView, Address, ProgramResult,
};
use sigmabuffer::SigmaBuffer;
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
        1 => { let (offset, bytes) = at(rest)?; NanoBuffer::write(buffer, authority, offset, bytes) }
        2 => NanoBuffer::close(buffer, authority),
        3 => { let (offset, bytes) = at(rest)?; SigmaBuffer::write(program, buffer, authority, offset, bytes) }
        4 => SigmaBuffer::close(program, buffer, authority),
        6 => {
            let new_authority = accounts.get(3).ok_or(ProgramError::NotEnoughAccountKeys)?;
            NanoBuffer::assign(buffer, authority, new_authority)
        }
        // The path an Anchor program takes: owner and bytes, no AccountView.
        8 => {
            let bytes = buffer.try_borrow()?;
            let (key, data) = nanobuffer::parse(&buffer.owner(), &bytes)?;
            expect(data, rest).and(expect(key.as_ref(), authority.address().as_ref()))
        }
        9 => expect(SigmaBuffer::from_account_view(buffer, program)?.data(), rest),
        10 => {
            let buffer = NanoBuffer::from_account_view(buffer)?;
            expect(buffer.data(), rest).and(expect(buffer.authority().as_ref(), authority.address().as_ref()))
        }
        12 => {
            let holder = authority;
            let buffer = NanoBuffer::from_account_view(buffer)?;
            let proof = buffer.frozen(holder.address())?;
            expect(proof, rest)
        }
        13 => {
            let writer = accounts.get(3).ok_or(ProgramError::NotEnoughAccountKeys)?;
            let (holder, bump) = (authority, rest);
            let seeds = [Seed::from(b"hold".as_slice()), Seed::from(bump)];
            NanoBuffer::assign_signed(buffer, holder, writer, &[Signer::from(&seeds)])
        }
        14 => {
            let proof = Data::from_instruction(&[], &accounts[..1])?;
            expect(&proof, rest)
        }
        _ => Err(ProgramError::InvalidInstructionData),
    };
    result
}
