//! HTML -> plain text for indexing. Not a renderer: it only needs to keep the
//! words and rough paragraph breaks so FTS5 and snippets read well.
//! The `expect`s below are on constant patterns covered by the unit test.

use std::sync::LazyLock;

use regex::Regex;

static DROP_BLOCKS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<script\b.*?</script\s*>|<style\b.*?</style\s*>|<noscript\b.*?</noscript\s*>|<template\b.*?</template\s*>").expect("static regex"));
static BREAKS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<\s*(br|/p|/div|/li|/h[1-6]|/pre|/blockquote|/tr)\b[^>]*>").expect("static regex"));
static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<[^>]*>").expect("static regex"));
static ENTITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});").expect("static regex"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t\u{a0}]+").expect("static regex"));
static NEWLINES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\n\s*(\n\s*)*").expect("static regex"));

fn decode_entity(e: &str) -> Option<String> {
    let c = if let Some(hex) = e.strip_prefix("#x").or_else(|| e.strip_prefix("#X")) {
        char::from_u32(u32::from_str_radix(hex, 16).ok()?)?
    } else if let Some(dec) = e.strip_prefix('#') {
        char::from_u32(dec.parse().ok()?)?
    } else {
        match e {
            "amp" => '&', "lt" => '<', "gt" => '>', "quot" => '"', "apos" => '\'',
            "nbsp" => ' ', "mdash" => '—', "ndash" => '–', "hellip" => '…',
            "rsquo" => '\u{2019}', "lsquo" => '\u{2018}', "rdquo" => '\u{201d}', "ldquo" => '\u{201c}',
            _ => return None,
        }
    };
    Some(c.to_string())
}

pub fn html_to_text(html: &str) -> String {
    let s = DROP_BLOCKS.replace_all(html, " ");
    let s = BREAKS.replace_all(&s, "\n");
    let s = TAGS.replace_all(&s, " ");
    let s = ENTITY.replace_all(&s, |c: &regex::Captures<'_>| {
        decode_entity(&c[1]).unwrap_or_else(|| c[0].to_owned())
    });
    let s = SPACES.replace_all(&s, " ");
    NEWLINES.replace_all(s.trim(), "\n").into_owned()
}

#[cfg(test)]
mod tests {
    use super::html_to_text;

    #[test]
    fn strips_and_decodes() {
        let html = "<p>Use <code>curl -d</code> &amp; friends&#x27;</p><script>evil()</script><pre>a&lt;b</pre><p>x&nbsp;&#8212;y &bogus;</p>";
        assert_eq!(html_to_text(html), "Use curl -d & friends'\na<b\nx —y &bogus;");
    }
}
