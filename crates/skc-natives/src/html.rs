//! HTML to Markdown conversion.

use html_to_markdown_rs::{ConversionOptions, PreprocessingOptions, PreprocessingPreset, convert};
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::task;

/// Options for HTML to Markdown conversion.
#[napi(object)]
#[derive(Debug, Default)]
pub struct HtmlToMarkdownOptions {
	/// Remove navigation elements, forms, headers, footers.
	pub clean_content: Option<bool>,
	/// Skip images during conversion.
	pub skip_images:   Option<bool>,
}

/// Convert HTML source to Markdown with optional preprocessing.
///
/// # Errors
/// Returns an error if the conversion fails or the worker task aborts.
#[napi]
pub fn html_to_markdown(
	html: String,
	options: Option<HtmlToMarkdownOptions>,
) -> task::Promise<String> {
	let options = options.unwrap_or_default();
	let clean_content = options.clean_content.unwrap_or(false);
	let skip_images = options.skip_images.unwrap_or(false);

	task::blocking("html_to_markdown", (), move |_| to_markdown(&html, clean_content, skip_images))
}

fn to_markdown(html: &str, clean_content: bool, skip_images: bool) -> Result<String> {
	let conversion_opts = ConversionOptions {
		skip_images,
		preprocessing: PreprocessingOptions {
			enabled:           clean_content,
			preset:            PreprocessingPreset::Aggressive,
			remove_navigation: true,
			remove_forms:      true,
		},
		..Default::default()
	};

	convert(html, Some(conversion_opts))
		.map_err(|err| Error::from_reason(format!("Conversion error: {err}")))
}

#[cfg(test)]
mod tests {
	use super::to_markdown;

	/// Converts on a 4 MiB stack, the size Bun gives native work on every
	/// platform. An overflow aborts the whole test process, so returning at all
	/// is part of what these tests check.
	fn convert_like_bun(html: String, clean_content: bool) -> String {
		std::thread::Builder::new()
			.stack_size(4 << 20)
			.spawn(move || to_markdown(&html, clean_content, false))
			.expect("thread should start")
			.join()
			.expect("conversion should not panic")
			.expect("conversion should succeed")
	}

	#[test]
	fn deeply_nested_pages_convert_instead_of_overflowing_the_stack() {
		// A custom element makes the converter repair the page with html5ever and
		// parse it again. That can nest far deeper than the source: `<div />` counts
		// as an opening tag, and open formatting tags are copied into every later
		// paragraph.
		let repaired = "<x-card></x-card>";
		let open_tags: String = (0..100).map(|id| format!("<b id={id}>")).collect();
		let paragraphs = "<p>x<!--a---></p><!-- -->".repeat(100);
		let pages = [
			("open lists", "<ul>".repeat(20_000)),
			("open blocks", "<div>".repeat(20_000)),
			("nested tables", format!("{repaired}{}", "<table><td>".repeat(6_000))),
			("self-closed blocks", format!("{repaired}{}", "<div />".repeat(6_000))),
			("copied formatting", format!("{repaired}<p>{open_tags}x</p>{paragraphs}")),
		];
		for (name, page) in pages {
			for clean_content in [false, true] {
				let markdown = convert_like_bun(format!("{page}<p>last words"), clean_content);
				assert!(markdown.contains("last words"), "{name}, clean_content={clean_content}");
			}
		}
	}

	#[test]
	fn nesting_added_while_repairing_a_page_does_not_overflow_the_stack() {
		// This source is never more than two tags deep. The repair copies the open
		// `<b>` into every later paragraph, so a check on the source cannot see the
		// depth: a limit low enough to stop this page would also refuse the ordinary
		// page below.
		let paragraphs = "<p>x<!--a---></p><!-- -->".repeat(6_000);
		for clean_content in [false, true] {
			let page = format!("<x-card></x-card><p><b>x</p>{paragraphs}<p>last words");
			let markdown = convert_like_bun(page, clean_content);
			assert!(markdown.contains("last words"), "clean_content={clean_content}");
		}
	}

	#[test]
	fn long_pages_with_unclosed_tags_keep_every_link_in_order() {
		// Old pages leave `<p>` and `<li>` open, so the parser nests each one in the
		// last. That must not cost the page any text or links.
		for tag in ["p", "li"] {
			let page: String = (0..5_000)
				.map(|id| format!("<{tag}><a href=\"{id}.html\">Subject {id}</a>\n"))
				.collect();
			let markdown = convert_like_bun(page, true);

			let mut rest = markdown.as_str();
			for id in 0..5_000 {
				let link = format!("[Subject {id}]({id}.html)");
				let Some((_, after)) = rest.split_once(link.as_str()) else {
					panic!("<{tag}>: {link} is missing or out of order");
				};
				rest = after;
			}
		}
	}

	#[test]
	fn ordinary_nested_page_keeps_its_structure() {
		let page = concat!(
			r#"<nav><a href="/">Home</a></nav><article><h1>Guide</h1>"#,
			r#"<p>Some <b>bold</b> text with <a href="/docs">a link</a>.</p>"#,
			"<ul><li>One<ul><li>Two<ol><li>Three</li></ol></li></ul></li></ul>",
			"<table><tr><th>Key</th><th>Value</th></tr>",
			"<tr><td>a</td><td>1</td></tr></table></article>",
		);
		assert_eq!(
			convert_like_bun(page.to_owned(), true),
			concat!(
				"# Guide\n\nSome **bold** text with [a link](/docs).\n\n",
				"- One\n  - Two\n    1. Three\n\n",
				"| Key | Value |\n| --- | --- |\n| a | 1 |\n",
			)
		);
	}
}
