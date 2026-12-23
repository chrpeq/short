// Docs tab — plain-language, task-first guide to short.

import { useEffect, useState, type ReactNode } from 'react';
import { PREMIUM_CAP } from '../../src/core/lifecycle-availability';

const Section = ({ id, icon, title, children }: { id: string; icon: string; title: string; children: ReactNode }) => (
  <section id={id} className="doc-section">
    <h2><span className="doc-icon">{icon}</span>{title}</h2>
    {children}
  </section>
);

const NAV: [string, string, string][] = [
  ['start', '🧭', 'Start here'],
  ['use', '💬', 'Use it'],
  ['find', '🔎', 'Find a code'],
  ['add', '➕', 'Add a code'],
  ['manage', '✏️', 'Change or remove'],
  ['status', '🏷️', 'What a status means'],
  ['browser', '🖥️', 'Browser app'],
  ['command', '⌨️', 'Commands'],
  ['rules', '✅', 'Good to know'],
  ['later', '⚙️', 'For later'],
];

export function Doc() {
  const [activeSection, setActiveSection] = useState('start');

  useEffect(() => {
    const main = document.querySelector('.main');
    const updateActiveSection = () => {
      const top = main?.getBoundingClientRect().top ?? 0;
      const current = NAV.reduce((active, [id]) => {
        const section = document.getElementById(id);
        return section && section.getBoundingClientRect().top <= top + 100 ? id : active;
      }, 'start');
      setActiveSection(current);
    };

    main?.addEventListener('scroll', updateActiveSection, { passive: true });
    window.addEventListener('hashchange', updateActiveSection);
    updateActiveSection();
    return () => {
      main?.removeEventListener('scroll', updateActiveSection);
      window.removeEventListener('hashchange', updateActiveSection);
    };
  }, []);

  return (
    <div className="doc">
      <header className="doc-hero">
        <p className="doc-kicker">Short documentation</p>
        <h1>Write less. Stay clear.</h1>
        <p>short turns words you use often into short codes. Start by looking one up, then add a code only when a phrase keeps repeating.</p>
        <p className="doc-start"><b>Start here:</b> open a terminal and type <code>short</code>. Type what you mean, then press Enter to see the matching code.</p>
      </header>
      <nav className="doc-nav" aria-label="Documentation sections">
        {NAV.map(([id, icon, label]) => (
          <a key={id} href={`#${id}`} className={activeSection === id ? 'active' : undefined} onClick={() => setActiveSection(id)}>{icon} {label}</a>
        ))}
      </nav>

      <Section id="start" icon="🧭" title="What is short?">
        <p>
          <b>short lets you say more by writing less.</b> A short code stands for a phrase you use often.
          For example, <code>lat gantt</code> means <em>latest status of gantt</em>.
        </p>
        <p>
          You do not need to memorise a new language. Use a code when it is useful; write the full words
          when that feels clearer. In an AI chat where short is connected, the AI looks up known codes before
          it responds.
        </p>
        <p>
          <b>Two installs that share a disk</b> (the two operating systems of a dual-boot machine, say) can be paired as
          peers. After switching to one, run <code>short stat</code> to read the seat and peer state, run <code>short sync</code>
          once to pull the offline peer's audited changes, then run <code>short stat</code> again to confirm the result. The
          app's status is the shared record; nothing else needs to move between them. A single install needs none of this.
        </p>
      </Section>

      <Section id="use" icon="💬" title="Use it in your normal writing">
        <p>Write as you normally would. Replace only the repeated parts with codes you know.</p>
        <pre>{`You write:       lat gantt
It means:        latest status of gantt

You write:       iw #2 bc the def wording is unclear
It means:        improve wording #2 because the default wording is unclear`}</pre>
        <p>
          Codes and ordinary words can sit together. If short is not connected to a chat, just write the full
          words instead. Nothing breaks.
        </p>
      </Section>

      <Section id="find" icon="🔎" title="Find a code">
        <p>The easiest way is to type <code>short</code> in a terminal. Start typing what you mean. The list narrows as you type. This picker shows active codes only, because every result is something you can use now; retired and reserved records remain available in the browser Registry.</p>
        <pre className="doc-command">{`short
short des     # opens the same list with "des" already typed`}</pre>
        <p>Press Enter to open the selected code. Press Esc if you do not want to choose anything.</p>
        <p><b>“Look up a code” simply means:</b> ask short to show the full words behind it. For example, <code>short lat</code> shows what <code>lat</code> means.</p>
        <p><b>Words in angle brackets are instructions for you to replace.</b> For example, <code>short &lt;code&gt;</code> means “type <code>short</code>, then the actual code you want”—such as <code>short lat</code>. Do not type the brackets.</p>
        <p>These are useful when you already know what you want:</p>
        <pre>{`short lat                 # show what lat means
short search screenshot   # find a code by its full meaning
short entry lat           # show the full record for lat`}</pre>
      </Section>

      <Section id="add" icon="➕" title="Add a normal code">
        <p>Most new codes are simple phrases. Here is a complete example. We will make <code>prv</code> mean <em>please review</em>.</p>
        <ol>
          <li>
            <b>Check that the code is free.</b>
            <pre className="doc-command">{`short conflict prv`}</pre>
          </li>
          <li>
            <b>Add it, with the words it should stand for.</b>
            <pre className="doc-command">{`short add prv "please review" --reason "a phrase we use often"`}</pre>
            <p><code>--reason</code> is an optional short note explaining why you added it; leave it out if there is nothing to say.
              After saving, short may list a possible misspelling or a similar existing code or meaning. That is advice only:
              the entry is saved exactly as you typed it.</p>
          </li>
          <li>
            <b>Look it up to check it worked.</b>
            <pre className="doc-command">{`short prv
# shows: please review`}</pre>
          </li>
        </ol>
        <p>Replace <code>prv</code> and <code>please review</code> with your own code and phrase. The system refuses a code that is already taken, reserved, or unsafe to use.</p>
        <p>
          <b>One active phrase has one code.</b> short also refuses a second unrelated active code for the same words, even
          if their case, punctuation, or order changes. For example, after <code>complete task</code> exists,
          <code>task complete</code> is refused. Reuse the existing code. Deliberate variants are accepted only when both
          entries have been placed in the same explicit family.
        </p>
      </Section>

      <Section id="manage" icon="✏️" title="Change or remove a code">
        <p>Codes are not fixed. You can reword one, take one out of use, bring it back, or remove it for good.</p>
        <ul>
          <li><b>Edit</b> — change the words a code stands for. The code keeps working. Needs the version you are changing.</li>
          <li><b>Retire</b> — the code stops working, but its history is kept and nobody can take the code. You can undo this.</li>
          <li><b>Restore</b> — bring a retired code back into use, unless it was marked ambiguous, there is no free slot, or an unrelated active code now owns the same words.</li>
          <li><b>Delete</b> — remove the code and everything about it, permanently. This cannot be undone.</li>
        </ul>
        <p>
          <b>Retire is usually what you want.</b> It stops a code you have finished with, without losing the record of what it
          meant, and without letting the same letters come back later meaning something else. Choose <b>Delete</b> only when the
          entry should leave no trace — for example, one you added by mistake.
        </p>
        <pre className="doc-command">{`short retire prv --reason "not used any more" --confirm prv
short restore prv --reason "needed again" --confirm prv
short delete prv --reason "added by mistake" --confirm prv`}</pre>
        <p>
          <b>A reason is optional.</b> Add <code>--reason</code> if you want to record a note; leaving it blank is valid.
          Edits, retirements and restorations keep a supplied note in the entry's history. A delete keeps a supplied note
          in its deletion record. Retire, Restore and Delete require <code>--confirm</code> with the code typed exactly;
          an ordinary edit does not require that confirmation.
        </p>
        <p>
          <b>Editing needs one extra step</b>, because an edit replaces wording someone may have changed since you last looked.
          Check the entry first, note its <b>version</b>, then pass that number back:
        </p>
        <pre className="doc-command">{`short entry prv
# ... "version": 3

short edit prv "please review this" --expect-version 3`}</pre>
        <p>
          If the entry changed in the meantime, the edit is refused and nothing is overwritten — look again and reapply your
          change. Running <code>short edit</code> without <code>--expect-version</code> simply tells you the current version, and
          changes nothing.
        </p>
        <p>
          <b>Restore is not always possible.</b> A code the benchmark marked ambiguous (class X) cannot be brought back, and a
          single-character code cannot be restored while all {PREMIUM_CAP} premium slots are in use. A restore is also refused when an
          unrelated active code already owns the same normalized words. short says why and leaves the entry alone; in the browser
          app the Restore button is simply not offered for conditions known when the entry is loaded, with the reason shown instead.
        </p>
        <p>
          <b>In this browser app:</b> open <b>Registry</b> and click the row you want. The editing fields appear immediately:
          change the wording and click <b>Save changes</b>. The fields stay visible after saving. The reason is optional, and
          you do not need to type the code again. Retire, Restore and Delete still explain their effect and ask for the code.
        </p>
        <p>
          <b>What a delete keeps.</b> Only the code, who deleted it, why, and when — never the words it used to mean. You can see
          that list at the bottom of the Registry tab, or with <code>short deletion</code>. Afterwards the code is usually free for
          something new; check with <code>short conflict &lt;code&gt;</code>, because a separate rule can still block it.
        </p>
      </Section>

      <Section id="status" icon="🏷️" title="What a code's status means">
        <p>
          Every entry carries a <b>status</b>. It is the difference between a code that works, a code that is being held back,
          and a code that is gone — and it decides which buttons the Registry offers you.
        </p>
        <table>
          <tbody>
            <tr><td>active</td><td><b>Works.</b> The code expands when you type it. This is the normal state.</td></tr>
            <tr><td>reserved</td><td><b>Held on purpose.</b> It does not expand, and nobody can assign it. The row exists to stop those letters being used — either to keep a slot free, or because the letters already mean something and giving them a second meaning would be confusing.</td></tr>
            <tr><td>retired</td><td><b>Finished with, but remembered.</b> It stops expanding, its history is kept, and the code stays blocked so it can never come back meaning something else. You can restore it.</td></tr>
            <tr><td>deleted</td><td><b>Gone.</b> Not a status on an entry — the entry no longer exists. Only a note of the code, who removed it, why, and when is kept, and the letters usually become free for something new.</td></tr>
          </tbody>
        </table>
        <p>
          <b>Reserved is the one that surprises people.</b> It looks like clutter in the list, but it is doing a job: it is the
          reason nobody can quietly take those letters. Deleting a reserved code releases them, which is the opposite of what it
          is there for.
        </p>

        <p className="doc-start"><b>A real example — three entries that all say “continue”.</b></p>
        <table>
          <tbody>
            <tr><td>c</td><td><b>active</b>, single-character ⚡ — expands <em>only</em> when the whole message is <code>c</code>. Inside a sentence it stays an ordinary letter.</td></tr>
            <tr><td>cc</td><td><b>active</b> — expands anywhere, so <code>cc when you get a chance</code> works. The one actually in use.</td></tr>
            <tr><td>cont</td><td><b>reserved</b> — never expands. It is held because <code>cont</code> is the spelling an AI naturally reaches for, so those letters are kept out of circulation rather than handed to a different meaning.</td></tr>
          </tbody>
        </table>
        <p>
          At a glance those look like three copies of one word to tidy up. They are not. <code>c</code> and <code>cc</code>
          differ by <b>where they work</b>, not by meaning — that is the single-character rule below — and their shared explicit
          family records that this duplication is deliberate. And <code>cont</code> is not
          a code at all; it is a block. Removing it would free <code>cont</code> for reassignment, which is exactly what its row
          exists to prevent.
        </p>
        <p>
          <b>Before removing anything, look first.</b> <code>short entry &lt;code&gt;</code> shows the status, how often it has
          been used, and its history. If a code is simply finished with, <b>retire</b> it — that keeps the record and keeps the
          letters locked. Save <b>delete</b> for entries that should never have existed.
        </p>
        <pre className="doc-command">{`short entry cc        # status, uses, history
short conflict cont   # why those letters are unavailable`}</pre>
      </Section>

      <Section id="browser" icon="🖥️" title="Use this browser app">
        <p>
          <b>Registry</b> is the list of codes. Search it, filter it, then click a row to open its editing fields and details.
          Change the wording and use <b>Save changes</b>; the <b>Manage</b> panel also offers retire, restore or delete.
          <b> Conflict</b> tells you whether a new code is safe to use. <b>Statistics</b> shows overall use.
        </p>
        <p>
          <b>Candidate</b> is for suggested codes that need a yes or no decision. Each row says what it is: your own
          <b>owner proposal</b>, a <b>scored proposal</b> from the optimiser, an unscored <b>raw guess</b>, or a
          <b>sync conflict</b> from the other seat. Use its buttons to accept or reject a proposal or resolve a sync
          conflict. Looking a code up never adds anything here; to suggest one for later, run
          <code>short propose &lt;code&gt; &lt;meaning&gt;</code>. For now, the simplest way to add a code is the terminal
          command above. While you edit an entry, possible misspellings and similar codes are listed under the fields as
          advice; they never stop Save.
        </p>
      </Section>

      <Section id="command" icon="⌨️" title="Remember the useful commands">
        <pre>{`short                 browse and find a code
sho                   quick compatibility alias for short; does exactly the same thing
short --help          show this command list in the terminal
short --docs          print the link to this page
short <query>         open the active-code picker with a filter: for example, short d
short -r 'text'       show the full words for codes in a sentence
short conflict <code> check a code before you add it
short add …           add a code: see the worked example above
short propose <code> <meaning>
                      suggest a code to decide later (short candidate)
short entry <code>    look first — shows the version an edit must quote
short edit <code> … --expect-version <n>
                      change what a code stands for
short retire <code>   stop a code working, keeping its history
short restore <code>  bring a retired code back
short delete <code>   remove a code permanently — cannot be undone
short deletion        list codes that were deleted
short search <words>  find a code by its meaning
short export [--format md|csv|html|json] [--portable] [--stdout]
                      write the registry to <state dir>/export/`}</pre>
        <p>
          Commands use <code>--</code> where needed, such as <code>short --help</code>. That keeps them separate
          from the actual shorthand codes in the registry.
        </p>
        <p><code>short</code> remains the name used in documentation and system integration. <code>sho</code> is simply a faster way to run the same CLI.</p>
        <p>
          Working in an online AI chat (ChatGPT, claude.ai) where this system cannot run? Use the <b>Export</b> button
          on the Registry tab with the format left on <code>md</code> — or <code>short export &gt; codebook.md</code> — to
          get a self-contained document you can paste or upload there so that assistant understands the shorthand too.
          Regenerate it after registry changes.
        </p>
        <p>
          The same Export button offers four formats, chosen from the selector beside it:
        </p>
        <ul>
          <li><b>md</b> — the codebook above. Always sanitised for sharing, and limited to active and retired codes,
            because a foreign assistant has no use for codes that are not live.</li>
          <li><b>csv</b> — spreadsheet work: sort, filter, pivot. Every code in all four statuses, with 22 columns,
            and safe to open by double-click (values that would otherwise be read as formulas are neutralised).</li>
          <li><b>html</b> — a self-contained review page with search, filters, column sorting, and print styling.
            It opens straight from a file with no network and no running service.</li>
          <li><b>json</b> — the exact machine-readable form: nothing is altered, and aliases keep their full
            phrase, weight, and source rather than being flattened to text.</li>
        </ul>
        <p>
          <b>csv or json?</b> They differ on purpose. CSV chooses spreadsheet safety, so it neutralises risky
          values and flattens aliases to a plain list. JSON chooses exactness and mutates nothing. Reach for CSV
          to work with the data by hand, and for JSON when something else has to read it faithfully.
        </p>
        <p>
          <b>Where the file goes.</b> The <b>Export</b> button downloads through your browser, so the file lands
          wherever your browser puts downloads, under a dated name like <code>short-registry-260901.csv</code> —
          a file leaving the machine wants the date in its name. The <code>short export</code> command instead
          writes into <code>export/</code> in its state directory and prints the path, under a stable undated name like
          <code>short-registry.csv</code>, so re-exporting overwrites in place and that directory never fills up.
          Use <code>short export --format json --stdout</code> to stream it instead — for piping, or for
          redirecting somewhere of your own choosing.
        </p>
        <p>
          To put the command's files somewhere else, set <code>SHORT_EXPORT_DIR</code>. It is a normal setting
          rather than a hidden switch, and short is deliberately careful with it: it creates the directory if it
          is missing, never changes the permissions of one that already exists — it has to be private and yours,
          or the export is refused — and only ever writes the <code>short-registry.*</code> files inside it.
          Anything else already in that directory is left alone.
        </p>
        <p>
          <b>The portable toggle</b> is a separate choice from the format. csv, html, and json export your full local
          content by default, because their job is your own review. Tick <b>portable</b> to run the same file through
          the sanitiser that strips machine-local references, and it becomes safe to share off this machine. Markdown
          is always portable, so the toggle is shown ticked and locked when <code>md</code> is selected. Every exported
          file says which it is, inside the file itself.
        </p>
      </Section>

      <Section id="rules" icon="✅" title="Good to know">
        <ul>
          <li><b>Full words are always fine.</b> short is optional help, not a rule that forces you to write differently.</li>
          <li><b>One code has one recorded meaning.</b> Changes are recorded with the actor and any optional reason you supply.</li>
          <li><b>One active phrase has one code.</b> A second unrelated code cannot take the same normalized words in another order; deliberate variants must share a family.</li>
          <li><b>Retired codes stay reserved.</b> A code you retire cannot be handed to a different meaning later, so old messages never quietly change meaning.</li>
          <li><b>Do not guess.</b> If a code is unfamiliar, look it up with <code>short</code> or ask what it means.</li>
          <li><b>Single-letter codes are careful.</b> They only work by themselves, so ordinary writing is not accidentally changed.</li>
        </ul>
      </Section>

      <Section id="later" icon="⚙️" title="Only when you need more">
        <p>These are not everyday commands. Use <code>short --help</code> to see them again when you need them.</p>
        <ul>
          <li><b>Terms</b> name an important thing and carry a short definition.</li>
          <li><b>Directives</b> are instructions that tell an AI how to behave.</li>
          <li><b>Candidate, corpus, benchmark, and optimiser</b> help review and improve the registry over time.</li>
          <li><b>Service controls</b> are only for starting, stopping, or checking the local short service.</li>
        </ul>
        <p>Start with ordinary codes. You can learn the rest only if and when it becomes useful.</p>
      </Section>
    </div>
  );
}
