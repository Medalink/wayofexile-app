use crate::error::{Error, Result};
use crate::model::PageLink;

const MAX_LEN: usize = 2048;
const REFUSED: &str = "Use a web address that starts with https://.";
const NOT_ALLOWED: [char; 7] = ['"', '<', '>', '^', '|', '`', '\\'];

fn is_format_char(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

fn split_authority(rest: &str) -> (&str, &str) {
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    rest.split_at(end)
}

fn host_ok(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    labels.len() >= 2
        && labels.iter().all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
        })
        && labels
            .last()
            .is_some_and(|last| last.chars().any(|ch| ch.is_ascii_alphabetic()))
}

fn port_ok(port: Option<&str>) -> bool {
    port.is_none_or(|digits| {
        !digits.is_empty()
            && digits.chars().all(|ch| ch.is_ascii_digit())
            && digits.parse::<u32>().is_ok_and(|value| value <= 65_535)
    })
}

fn split_host(authority: &str) -> (&str, Option<&str>) {
    match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    }
}

fn bare_host(url: &str) -> bool {
    let (authority, _) = split_authority(url);
    let (host, port) = split_host(authority);
    !url.contains("://") && host_ok(host) && port_ok(port)
}

pub fn checked(raw: &str) -> Result<String> {
    let url = raw.trim();
    if url.len() > MAX_LEN {
        return Err(Error::message("That web address is too long."));
    }
    if url.contains('\\') {
        return Err(Error::message(
            "A web address cannot contain a backslash (\\).",
        ));
    }
    if url
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || is_format_char(ch))
    {
        return Err(Error::message(
            "A web address cannot contain spaces or invisible characters.",
        ));
    }
    if url.contains(NOT_ALLOWED) {
        return Err(Error::message(
            "A web address cannot contain \" < > ^ | or `.",
        ));
    }
    let rest = if bare_host(url) {
        url
    } else if let Some(rest) = url
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &url[8..])
    {
        rest
    } else {
        return Err(Error::message(REFUSED));
    };
    let (authority, _) = split_authority(rest);
    if authority.contains('@') {
        return Err(Error::message(
            "A web address with a user name or password is not allowed.",
        ));
    }
    let (host, port) = split_host(authority);
    if !host_ok(host) || !port_ok(port) {
        return Err(Error::message(REFUSED));
    }
    Ok(format!("https://{rest}"))
}

pub fn link(raw: &str) -> Option<PageLink> {
    let url = checked(raw).ok()?;
    let (authority, _) = split_authority(&url["https://".len()..]);
    let host = split_host(authority).0.to_ascii_lowercase();
    let shown = host
        .strip_prefix("www.")
        .filter(|rest| rest.contains('.'))
        .map_or(host.clone(), str::to_owned);
    Some(PageLink { url, host: shown })
}
