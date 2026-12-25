//! Not an example: a test program that drives every CPI helper of the
//! `nanobuffer` and `sigmabuffer` crates, for `cargo test examples`.
//!
//! Accounts: [buffer, authority, program]. Data: an op byte, then
//!   1 nano write [offset u32][bytes]   2 nano close
//!   3 sigma write [offset u32][bytes]   4 sigma close
//!   5 nano write_raw [raw]   6 nano assign (new authority: account 3)
//!   7 sigma write_raw [raw]
//!   8 nano unchecked read: data == [expected]   9 sigma unchecked read: data == [expected]
//! Instruction data is read-only, so payloads are copied into a stack
//! scratch with the 4 spare tag bytes after them.
#![no_std]
use nanobuffer::NanoBuffer;
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};
use sigmabuffer::SigmaBuffer;
use solana_address::address;

entrypoint!(process);
nostd_panic_handler!();

const MY_SIGMABUFFER: Address = address!("MySigmaProgram11111111111111111111111111111");

fn offset_and_bytes(data: &[u8]) -> Result<(u32, &[u8]), ProgramError> {
    let (offset, bytes) = data
        .split_at_checked(4)
        .ok_or(ProgramError::InvalidInstructionData)?;
    Ok((u32::from_le_bytes(offset.try_into().unwrap()), bytes))
}

/// `bytes` plus 4 spare bytes, in `scratch`.
fn with_tag<'a>(scratch: &'a mut [u8; 512], bytes: &[u8]) -> Result<&'a mut [u8], ProgramError> {
    let data = scratch
        .get_mut(..bytes.len() + 4)
        .ok_or(ProgramError::InvalidInstructionData)?;
    data[..bytes.len()].copy_from_slice(bytes);
    Ok(data)
}

pub fn process(_program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [buffer, authority, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (op, rest) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let mut scratch = [0u8; 512];
    match op {
        1 => {
            let (offset, bytes) = offset_and_bytes(rest)?;
            NanoBuffer::write(buffer, authority, offset, with_tag(&mut scratch, bytes)?)
        }
        2 => NanoBuffer::close(buffer, authority),
        3 => {
            let (offset, bytes) = offset_and_bytes(rest)?;
            SigmaBuffer::write(
                buffer,
                &MY_SIGMABUFFER,
                authority,
                offset,
                with_tag(&mut scratch, bytes)?,
            )
        }
        4 => SigmaBuffer::close(buffer, &MY_SIGMABUFFER, authority),
        5 => NanoBuffer::write_raw(buffer, authority, rest),
        6 => NanoBuffer::assign(
            buffer,
            authority,
            accounts.get(3).ok_or(ProgramError::NotEnoughAccountKeys)?,
        ),
        7 => SigmaBuffer::write_raw(buffer, &MY_SIGMABUFFER, authority, rest),
        // SAFETY: test only; nothing else borrows the buffer here.
        8 => {
            let buf = unsafe { NanoBuffer::from_account_view_unchecked(buffer) };
            if buf.data() == rest && buf.authority() == authority.address() {
                Ok(())
            } else {
                Err(ProgramError::InvalidAccountData)
            }
        }
        9 => {
            let buf = unsafe { SigmaBuffer::from_account_view_unchecked(buffer) };
            if buf.data() == rest {
                Ok(())
            } else {
                Err(ProgramError::InvalidAccountData)
            }
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}
