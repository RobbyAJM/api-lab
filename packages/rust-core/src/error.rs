use thiserror::Error;

#[derive(Error, Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    #[error("undefined variable: {0}")]
    UndefinedVariable(String),

    /// A variable that cannot be expanded: it refers to itself, or nests too deep or too large.
    #[error("{0}")]
    Variable(template::Error),

    #[error("cryptography error: {0}")]
    Crypto(String),

    #[error("invalid input: {0}")]
    InvalidInput(String),

    #[error("serialization error: {0}")]
    Serialization(String),
}

impl From<template::Error> for CoreError {
    fn from(error: template::Error) -> Self {
        match error {
            template::Error::Undefined(name) => Self::UndefinedVariable(name),
            other => Self::Variable(other),
        }
    }
}
