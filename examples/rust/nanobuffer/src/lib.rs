//! Accepts a nanobuffer buffer written by `MY_AUTHORITY` that holds "gm".
#![no_std]
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};
use solana_address::address;

entrypoint!(process);
nostd_panic_handler!();

const MY_AUTHORITY: Address = address!("MyAuthority11111111111111111111111111111111");

pub fn process(_program_id: &Address, accounts: &mut [AccountView], _data: &[u8]) -> ProgramResult {
    let [buffer, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let data = nanobuffer::read(buffer, &MY_AUTHORITY)?;

    if *data != *b"gm" {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}
