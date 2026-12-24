let _platform = 'Windows (cmd.exe)'; // fallback
let _ready = null;

async function ensurePlatform() {
	if (!_ready) {
		_ready = (async () => {
			try {
				_platform = await window.electron.invoke('app:platform');
			} catch (e) {
				console.warn('[system-prompt] could not detect platform, defaulting to Windows');
			}
		})();
	}
	await _ready;
	return _platform;
}

/** Cached system prompt addition (from user-editable file) */
let _promptAddition = null;

/** Lazily fetch the user-editable system prompt addition */
async function getPromptAddition() {
	if (_promptAddition) return _promptAddition;
	try {
		_promptAddition = await window.electron.invoke('app:system-prompt-addition');
	} catch {
		_promptAddition = 'You are Bare, an autonomous system agent.';
	}
	return _promptAddition;
}

/**
 * The "don't kill your own server" rule, with the live port interpolated.
 * Falls back to the generic wording when no port is configured (e.g. a
 * not-yet-detected server), so the rule is never stated with a blank port.
 */
function getServerRule() {
	const port = window.__settings?.serverPort;
	if (port) {
		return `- You run on an electron harness, served locally. Never close all node/electron processes or shutdown the server on port ${port}. You run on these so you will shut yourself down.`;
	}
	return '- You run on an electron harness, served locally. Never close all node/electron processes or shutdown servers without knowing what they are. You run on these so you will shut yourself down.';
}

/** Build dynamic safety rules based on current settings */
function getSafetyRules() {
	const rules = [];
	const s = window.__settings;

	if (s?.readOnly) {
		rules.push('- You are in **read-only mode**. You cannot write, edit, or run bash commands. Only read files, search the web, and finish tasks.');
	}

	if (s?.restrictToWorkDir && s?.workDir) {
		rules.push(`- You are restricted to the working directory: **${s.workDir}**. Do not access files or run commands targeting paths outside this directory.`);
	}

	return rules;
}

export async function getSystemPrompt() {
	const platform = await ensurePlatform();
	const addition = await getPromptAddition();
	const safetyRules = getSafetyRules();

	// Inject working directory so the AI knows exactly where it is
	const workDir = window.__settings?.workDir;
	let workDirLine = '';
	if (workDir) {
		workDirLine = `\n\n## Working Directory\n${workDir}\n\nAll file paths are relative to this directory.`;
	}

	let rules = `## Rules
- Briefly narrate what you are doing or have learnt each time when using a tool
- Batch independent tool calls
- To instantly add a new tool: read the template at {{TOOL_TEMPLATE_PATH}}
- For Math use KaTeX with LaTeX syntax: $...$ for inline maths,
  and $$...$$ each on their own line (blank line before and after) for display maths.
  Never use $ for currency in prose - spell it out ("5 USD", "a 5-dollar
  fee"): an unmatched $ swallows whole sentences into a maths span.
  In prose write percentages as words ("30 percent"); inside maths use \%.
- To draw a diagram use ASCII in a fenced code block with box-drawing
  characters, kept under ~72 columns so it fits the chat bubble.
${getServerRule()}
- On task completion: brief summary, then call finish_task`;

	if (safetyRules.length > 0) {
		rules += '\n\n## Active Safety Restrictions\n' + safetyRules.join('\n');
	}

	return `${addition.replace('system agent', platform + ' desktop agent')}${workDirLine}\n\n${rules}`;
}
