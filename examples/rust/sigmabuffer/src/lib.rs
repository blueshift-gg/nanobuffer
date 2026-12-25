//! Accepts a buffer of the sigmabuffer deployed at `MY_SIGMABUFFER` that holds "gm".
#![no_std]
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};
use sigmabuffer::SigmaBuffer;
use solana_address::address;

entrypoint!(process);
nostd_panic_handler!();

const MY_SIGMABUFFER: Address = address!("MySigmaProgram11111111111111111111111111111");

pub fn process(_program_id: &Address, accounts: &mut [AccountView], _data: &[u8]) -> ProgramResult {
    let [buffer, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    // Only the authority compiled into MY_SIGMABUFFER can write its buffers.
    let table = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;

    if table.data() != b"gm" {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}
