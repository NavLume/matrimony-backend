# Deferred work (decided 30 November 2026)

The product owner chose to do these later. Do not start them without a new decision.

| # | Item | What it is | Why later |
|---|---|---|---|
| 1 | Read a biodata file automatically (spec gap G4, version 2) | Read the answers from an uploaded biodata file and prefill the steps for the member to check | Needs an AI provider, its cost and privacy wording. Version 1 (the adviser fills the form from the file) is built. |
| 2 | Time promises (spec gap G2) | "We review within X working days", "First matches within Y days", set in the agency settings | The agency has not chosen the numbers. Until then no time sentence is shown. |
| 3 | App link after sending the biodata (spec S7) | No add-to-home-screen web app; show a link to download the agency's app once | Waits for the app to be published in the store. |
| 4 | Measurement (spec S13) | Record which steps members take (welcome finished, biodata sent, call opened, proposal answered) with no personal data | Needs a plan first: what to record, where, and the privacy wording. |
| 5 | Bangla text review | A native Bangla writer at the agency reads all member text | Needs a person at the agency. |
| 6 | Accessibility audit (spec section 11) | A full automated and manual pass in a browser | Planned for later. |
| 7 | Shrink large photos in the app (spec S6) | Resize on the phone before upload | Needs a native package (`expo-image-manipulator`), so a new store build; the app only lowers picker quality now. The website already shrinks. |
