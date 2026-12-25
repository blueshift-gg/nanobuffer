//! Accepts bytes of any size whose sha256 is the first 32 bytes of the
//! instruction data: the shape of a program that verifies a proof.
//!
//! Instruction data: `[sha256: 32][the bytes, if they fit]`.
//! Accounts: none, or `[buffer]` when it doesn't.
#![no_std]
use nanobuffer::Data;
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};

entrypoint!(process);
nostd_panic_handler!();

pub fn process(_program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let (expected, inline) = data
        .split_at_checked(32)
        .ok_or(ProgramError::InvalidInstructionData)?;

    // One line, whatever the size: inline when it fit the transaction, a buffer when it didn't.
    let proof = Data::from_instruction(inline, accounts)?;

    if solana_sha256_hasher::hash(&proof).as_ref() != expected {
        return Err(ProgramError::InvalidInstructionData);
    }
    Ok(())
}
