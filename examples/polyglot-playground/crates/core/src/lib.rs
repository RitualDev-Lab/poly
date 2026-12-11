pub fn health_status() -> &'static str {
    "ok"
}

#[cfg(test)]
mod tests {
    use super::health_status;

    #[test]
    fn reports_healthy() {
        assert_eq!(health_status(), "ok");
    }
}
