//! Not an example: a test program that drives every item of the `nanobuffer`
//! crate, for `cargo test examples`.
//!
//! Accounts: [buffer, authority, program]. Data: an op byte, then
//!   1 nano write [offset u32][bytes]   2 nano close
//!   3 sigma write [offset u32][bytes]   4 sigma close
//!   5 nano write [bytes][tag]   6 nano assign (new authority: account 3)
//!   7 sigma write [bytes][offset]
//!   8 nano read_bytes: data == [expected]   9 sigma read: data == [expected]
//! Instruction data is read-only, so ops 1 and 3 copy the bytes into a stack
//! scratch and put the tag after them.
#![no_std]
use nanobuffer::{sigma, Assign, Close, Write};
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};
use solana_address::address;

entrypoint!(process);
nostd_panic_handler!();

const MY_SIGMABUFFER: Address = address!("MySigmaProgram11111111111111111111111111111");

/// `[offset u32][bytes]` from the instruction as `[bytes][tag]`, in `scratch`.
fn tagged<'a>(
    scratch: &'a mut [u8; 512],
    data: &[u8],
    tag: fn(u32) -> [u8; 4],
) -> Result<&'a [u8], ProgramError> {
    let (offset, bytes) = data
        .split_at_checked(4)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let out = scratch
        .get_mut(..bytes.len() + 4)
        .ok_or(ProgramError::InvalidInstructionData)?;
    out[..bytes.len()].copy_from_slice(bytes);
    out[bytes.len()..].copy_from_slice(&tag(u32::from_le_bytes(offset.try_into().unwrap())));
    Ok(out)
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
    let mut scratch = [0u8; 512];
    let program = &MY_SIGMABUFFER;
    #[rustfmt::skip]
    let result = match op {
        1 => Write { buffer, authority, data: tagged(&mut scratch, rest, nanobuffer::tag)? }.invoke(),
        2 => Close { buffer, authority }.invoke(),
        3 => sigma::Write { program, buffer, authority, data: tagged(&mut scratch, rest, u32::to_le_bytes)? }.invoke(),
        4 => sigma::Close { program, buffer, authority }.invoke(),
        5 => Write { buffer, authority, data: rest }.invoke(),
        6 => {
            let new_authority = accounts.get(3).ok_or(ProgramError::NotEnoughAccountKeys)?;
            Assign { buffer, authority, new_authority }.invoke()
        }
        7 => sigma::Write { program, buffer, authority, data: rest }.invoke(),
        // The path an Anchor program takes: owner and bytes, no AccountView.
        8 => expect(nanobuffer::read_bytes(&buffer.owner(), &buffer.try_borrow()?, authority.address())?, rest),
        9 => expect(&sigma::read(buffer, program)?, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    };
    result
}
