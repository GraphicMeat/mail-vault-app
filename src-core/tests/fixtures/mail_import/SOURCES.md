# Mail import fixtures

Test data for `src-core/src/mail_import` (`tests/mail_import_*.rs`). Every file is synthetic or
published test data, and each is used unchanged under its own licence. The Thunderbird tests make
their profiles in a temporary directory and need no file here.

| File | Origin | Licence | SHA-256 |
| --- | --- | --- | --- |
| `workshop.pst` | OfficeIMO (EvotecIT/OfficeIMO, commit `32d44443ed2e`), `native-outlook-windows_Workshop.pst`: written by classic Outlook 16.0.20625.20174 through COM from synthetic records, `.invalid` addresses, no mail sent | MIT, Copyright (c) 2022 Evotec, see `LICENSE-OfficeIMO` | `32cfef0e0ecff51aa079fbb2b8e0c68f6bffee5b2cd101b30c696637d0d028a6` |
| `officeimo-native.olm` | OfficeIMO (same commit), `native-apple-20261003_outlook_native-outlook.olm`: exported by Microsoft Outlook for Mac 16.112.4 (Legacy mode) from a synthetic message | MIT, Copyright (c) 2022 Evotec, see `LICENSE-OfficeIMO` | `a179b91e5b1aa823c4d40560855085d1514d3fb8e9e358df66ccf0d269bde602` |
| `tika-various-body-types.pst` | Apache Tika (apache/tika, commit `141e95cd`), `testPST_variousBodyTypes.pst` from the tika-parsers test documents | Apache-2.0, Copyright The Apache Software Foundation (https://www.apache.org/licenses/LICENSE-2.0) | `24c5e6bbb8bf26a817c977283e40e7b69d2661fec0845abbe177f97efcb05fb0` |
| `empty.pst` | microsoft/outlook-pst-rs (commit `1397836e73b6`, crate outlook-pst 1.2.0), `crates/pst/examples/Empty.pst` | MIT, Copyright (c) Microsoft Corporation, see `vendor/outlook-pst/LICENSE` | `c16ae985d12011ad510ccb3b10f19d61b0c3b3311fa4696fb56b87812bd8d5c5` |

Expected values in the tests come from the producers' own records: OfficeIMO's
`native-outlook-windows_observations.json` (what Outlook reported for each item of `workshop.pst`:
classes, subjects, bodies, flag status, unread state, attachment names, lengths and SHA-256) and
`native-apple-20261003_manifest.json` (the OLM's two attachment SHA-256 values). Those two files are
not committed; the values the tests use are copied into the tests.

Not committed, on purpose: other PST files whose licence is unclear or which hold real third-party
mail. No OST and no ANSI PST holding mail is available under a usable licence, so the OST 4 KiB
layout and ANSI string decoding are tested at the unit level only.
