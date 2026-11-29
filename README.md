# CoviPanel Command-line Edition

**Title and abstract screening in Covidence · Version 1.3.0**

CoviPanel supports title and abstract screening in Covidence for librarians, information specialists, and researchers conducting systematic reviews. The Windows command-line application combines artificial intelligence (AI) recommendations with researcher review, explicit submission confirmation, and a local decision history.

Launch this edition with **Start CoviPanel.cmd**. The [browser-based CoviPanel](https://github.com/wnk4242/CoviPanel) is a separate application.

## Interface preview

These screenshots render the application's screen output using [fictional demo records](examples/demo/README.md) and illustrative recommendations. Terminal styling may vary.

**Project menu.** Access screening, settings, exports, backups, and study-history search from one project.

![CoviPanel project menu with screening, settings, export, backup, and study-history options](docs/screenshots/project-menu.png)

## Core capabilities

- **Review-specific criteria.** Define inclusion criteria, exclusion criteria, and response instructions separately for each project.
- **Review before submission.** Prepare recommendations for a batch, inspect abstracts, and confirm any decision or rationale changes. Studies are grouped by their original AI decision in the order Maybe, Yes, No; edits do not reorder pages during that review.
- **Auditable records.** Retain original AI responses separately from researcher edits and submission records, and export decisions and rationales to Excel.
- **Session continuity.** Resume compatible pending batches using saved responses, with uncertain submissions retained for investigation.

## Screening workflow

1. Select a Covidence review, then save its eligibility criteria and model settings.
2. Specify a batch size and prepare AI recommendations for researcher review.
3. Inspect the records and revise decisions or rationales where necessary.
4. Press **S** to save decisions locally or **C** to request submission of all prepared decisions.

Both actions include unchanged and unvisited records and require **y/yes + Enter** confirmation. **Esc/Enter** preserves a pending batch for later review and submission. Records saved with **S** are excluded from subsequent screening batches. Confirmed **X** cancellation deletes eligible unsubmitted responses and edits without creating a response backup.

![CoviPanel batch review showing a fictional abstract, recommendation, rationale, and review controls](docs/screenshots/batch-review.png)

## Failed studies and recovery

If an abstract fails during preparation, CoviPanel continues with the remaining studies and retains the failure details and any saved response. Batch review lists omitted studies. **S**, **C**, and **X** apply only to the successfully prepared decisions; failed entries remain available under **6. Review unfinished studies** and are excluded from automatic retries and new batches, including after settings changes.

To inspect a failure, select its list number and choose **1. Read saved response and failure details**. **2. Reset (check Covidence first)** checks the study online after explicit confirmation. A verified unvoted study is backed up and reset, making it eligible for a new batch; reset itself does not screen or vote. Saved responses may instead be recovered or reparsed using the technical worker commands. An explicit API retry may incur another charge.

Browser disconnections retain the bounded restart behavior, and uncertain vote attempts still pause submission. A repaired study needs its own review and confirmation; it cannot inherit approvals from completed studies. Numbered article titles are also distinguished from the separate Covidence study identifier.

## Study history search

Version 1.1 adds **7. Search study history**, which retrieves a record by its exact Covidence study number, such as `#123`. Researchers can inspect available original AI responses and recorded vote status, then confirm local decision or rationale corrections. These corrections update the applicable Excel history sheets without changing original AI responses, recorded online votes, or pending batch decisions. These operations use local records and do not request AI recommendations or submit votes.

![CoviPanel study-history result showing the local decision, saved abstract, original response, and editing controls](docs/screenshots/study-history.png)

## Installation

Windows, **Node.js 22.13 or newer**, Covidence access, and an OpenAI API key are required.

1. Run **Set Up This Computer.cmd** to install dependencies and Chromium.
2. Enter your own API key in `Setups/Settings/.env` before preparing recommendations.
3. Run **Start CoviPanel.cmd**, create a project, and sign in to Covidence when prompted.
4. Save the eligibility criteria and model settings before starting the screening workflow.

Fictional examples are available in [examples/demo](examples/demo/README.md) for demonstration purposes.

## Synchronizing a private backup

Version 1.3 adds a [folder-to-folder sync command](docs/sync.md) for a working copy and a private backup. It rehearses record merges, synchronizes the latest saved project settings, exports both histories, and retains verified recovery backups. A batch synced while prepared can later be saved with **S** and synced again without losing the save or researcher edits. Conflicting edits and vote evidence still stop synchronization.

Sync does not submit Covidence votes or request AI recommendations. Backup copies contain private research records and API configuration; browser sessions and installed runtimes remain machine-specific.

## Research use and data handling

AI recommendations require researcher assessment against the review protocol. Screening performance should be evaluated for each review. The application sends study information and screening instructions to the OpenAI API, and new recommendations may incur charges. Manage credentials, browser sessions, and research records according to institutional requirements.
