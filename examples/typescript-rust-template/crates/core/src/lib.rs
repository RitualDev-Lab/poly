pub fn greeting() -> &'static str {
    "hello from Rust"
}

#[cfg(test)]
mod tests {
    use super::greeting;

    #[test]
    fn returns_greeting() {
        assert_eq!(greeting(), "hello from Rust");
    }
}
