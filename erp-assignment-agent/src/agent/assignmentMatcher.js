/**
 * Assignment Matcher Service
 * Accurately matches uploaded files (from WhatsApp documents, Google Drive, or folder)
 * to active Sidus FILE UPLOAD assignments using normalized subject codes,
 * strict subject conflict guards, and mandatory subject verification.
 */

const path = require('path');
const db = require('../db/database');

const SUBJECT_ALIASES = {
  cs210: ['cs210', 'backend', 'node', 'express', 'api'],
  ds201: ['ds201', 'fds', 'data science', 'foundations of data science'],
  cs209: ['cs209', 'dsa', 'ads', 'advanced data structures', 'data structures'],
  ma113: ['ma113', 'math', 'linear algebra'],
  re102: ['re102', 'research', 'ethics'],
  ec201: ['ec201', 'english'],
  apt: ['apt', 'aptitude', 'quantitative aptitude', 'reasoning'],
};

const KNOWN_SHORT_SUBJECT_CODES = ['APT'];

const GENERIC_NON_CODE_WORDS = new Set([
  'LAB', 'QUIZ', 'TASK', 'FILE', 'PDF', 'DOC', 'DOCX', 'THE', 'AND', 'FOR',
  'MODULE', 'REPORT', 'PROJECT', 'JOURNAL', 'ASSIGNMENT', 'ASGT', 'HOMEWORK',
  'UNKNOWN', 'SUBJECT', 'UPLOAD', 'FINAL', 'DRAFT', 'NOTES', 'SLIDES',
]);

/**
 * Normalizes subject code patterns in text (e.g., "CS_209", "cs 209", "CS-209" -> "CS209", "apt" -> "APT")
 * Supports standard course codes: 2 to 4 letters followed by optional space/hyphen/underscore and 3 digits,
 * plus known standalone non-numeric subject codes like APT.
 */
function normalizeSubjectCodes(text) {
  if (!text) return '';
  let out = String(text).replace(
    /(?:^|([^A-Za-z0-9]))([A-Za-z]{2,4})[\s_-]?(\d{3})(?=$|[^A-Za-z0-9])/gi,
    (m, p0, p1, p2) => (p0 || '') + p1.toUpperCase() + p2
  );
  for (const shortCode of KNOWN_SHORT_SUBJECT_CODES) {
    const shortRegex = new RegExp(`(?:^|([^A-Za-z0-9]))(${shortCode})(?=$|[^A-Za-z0-9])`, 'gi');
    out = out.replace(shortRegex, (m, p0, p1) => (p0 || '') + p1.toUpperCase());
  }
  return out;
}

/**
 * Extracts all unique uppercase normalized subject codes from a string
 * (e.g., "CS_209_LAB_5.pdf" -> ["CS209"], "APT_Assignment_1.pdf" -> ["APT"])
 */
function extractSubjectCodes(text, extraTargetCodes = []) {
  if (!text) return [];
  const str = String(text);
  const regex = /(?:^|[^A-Za-z0-9])([A-Za-z]{2,4})[\s_-]?(\d{3})(?=$|[^A-Za-z0-9])/gi;
  const codes = new Set();
  let match;
  while ((match = regex.exec(str)) !== null) {
    const prefix = match[1].toUpperCase();
    const num = match[2];
    codes.add(`${prefix}${num}`);
  }

  const shortCandidates = new Set([...KNOWN_SHORT_SUBJECT_CODES]);
  for (const c of extraTargetCodes) {
    const clean = String(c || '').trim().toUpperCase();
    if (clean && !GENERIC_NON_CODE_WORDS.has(clean) && /^[A-Z0-9]{2,8}$/.test(clean)) {
      shortCandidates.add(clean);
    }
  }
  for (const shortCode of shortCandidates) {
    const shortRegex = new RegExp(`(?:^|[^A-Za-z0-9])${shortCode}(?=$|[^A-Za-z0-9])`, 'i');
    if (shortRegex.test(str)) {
      codes.add(shortCode);
    }
  }

  return Array.from(codes);
}

/**
 * Extracts normalized subject codes expected by an assignment record
 * (e.g. "CS210 - Backend..." -> ["CS210"], "APT - Quantitative Aptitude" -> ["APT"])
 */
function extractAssignmentSubjectCodes(assignment) {
  if (!assignment) return [];
  const rawSubject = String(assignment.subject || '');
  const rawId = String(assignment.assignment_id || assignment.assignmentId || '');
  const codes = new Set(extractSubjectCodes(`${rawSubject} ${rawId}`));

  const prefix = rawSubject.split(/\s*-\s*/)[0].trim().toUpperCase();
  if (
    prefix &&
    /^[A-Z]{2,6}(?:\d{2,4})?$/.test(prefix) &&
    !GENERIC_NON_CODE_WORDS.has(prefix)
  ) {
    codes.add(normalizeSubjectCodes(prefix));
  }

  return Array.from(codes);
}

/**
 * Strips normalized subject codes before scanning for assignment/lab sequence numbers
 * so numbers inside course codes (e.g. 210 in CS210) never masquerade as task numbers.
 */
function extractTaskNumbers(text, subjectCodes = []) {
  let stripped = normalizeSubjectCodes(text || '');
  stripped = stripped.replace(/\b[A-Z]{2,4}\d{3}\b/gi, ' ');
  for (const c of subjectCodes) {
    const esc = String(c || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (esc) {
      stripped = stripped.replace(new RegExp(esc, 'gi'), ' ');
    }
  }
  return stripped.match(/\d+/g) || [];
}

/**
 * Checks if candidate text has a conflicting or missing number relative to the required assignment number
 */
function hasNumberConflict(assignmentTitle, textToSearch, subjectCodes = []) {
  const cleanTitle = String(assignmentTitle || '').replace(/\s*\(.*?\)\s*$/, '').trim();
  const titleNums = cleanTitle.match(/\d+/g);
  if (!titleNums || titleNums.length === 0) return false;

  const requiredNum = titleNums[titleNums.length - 1];
  const fileNums = extractTaskNumbers(textToSearch, subjectCodes);

  // Reject if candidate has conflicting numbers OR lacks the required number altogether
  if (fileNums.length > 0 && !fileNums.includes(requiredNum)) {
    return true;
  }
  return false;
}

/**
 * Extracts normalized task category tokens (handles glued numbers like "lab5" or "assignment1")
 */
function extractTaskCategories(text) {
  const norm = String(text || '').replace(/[_-]+/g, ' ').toLowerCase();
  const cats = new Set();
  if (/(?:^|[^a-z])(lab|practical|experiment)(?=\d|[^a-z]|$)/i.test(norm)) cats.add('lab');
  if (/(?:^|[^a-z])(assignment|asgt|homework|hw|worksheet)(?=\d|[^a-z]|$)/i.test(norm)) cats.add('assignment');
  if (/(?:^|[^a-z])(project|capstone)(?=\d|[^a-z]|$)/i.test(norm)) cats.add('project');
  if (/(?:^|[^a-z])(quiz|test)(?=\d|[^a-z]|$)/i.test(norm)) cats.add('quiz');
  if (/(?:^|[^a-z])(journal|reflective|reflection)(?=\d|[^a-z]|$)/i.test(norm)) cats.add('journal');
  if (/(?:^|[^a-z])(case\s*study)(?=\d|[^a-z]|$)/i.test(norm)) cats.add('case_study');
  return Array.from(cats);
}

/**
 * Returns true if candidate file mentions a different assessment category or non-submission document keyword
 */
function hasTypeConflict(assignmentTitle, candidateText) {
  const cleanTitle = String(assignmentTitle || '').replace(/\s*\(.*?\)\s*$/g, '').trim();
  const normCandidate = String(candidateText || '').replace(/[_-]+/g, ' ').toLowerCase();

  // Never match study materials / lecture notes / syllabi as a completed upload
  if (/(?:^|[^a-z])(notes|slides|lecture|syllabus|handout|draft)(?=\d|[^a-z]|$)/i.test(normCandidate)) {
    return true;
  }

  const titleCats = extractTaskCategories(cleanTitle);
  const fileCats = extractTaskCategories(normCandidate);
  if (titleCats.length > 0 && fileCats.length > 0) {
    const overlaps = fileCats.some((fc) => titleCats.includes(fc));
    if (!overlaps) {
      return true;
    }
  }
  return false;
}

/**
 * Strict deterministic verification: requires an explicit subject-code match (CS210, DS201, MA113,
 * EC201, APT, etc.) PLUS assignment number and compatible type/category.
 * Never allows a generic filename like "Assignment_1.pdf" to match across subjects.
 */
function evaluateStrictFileMatchForAssignment(assignment, candidateFile = {}) {
  const fileName = candidateFile.filename || candidateFile.name || '';
  const caption = candidateFile.caption || '';
  const combinedHeader = `${caption} ${fileName}`.trim();
  if (!combinedHeader) {
    return { matched: false, score: 0, reason: 'Empty filename/caption' };
  }

  const asgtCodes = extractAssignmentSubjectCodes(assignment);
  const detectedCodes = extractSubjectCodes(combinedHeader, asgtCodes);

  // 1. Must detect subject code cleanly and MUST match this assignment's subject code
  if (asgtCodes.length > 0) {
    const matchedCode = asgtCodes.find((c) => detectedCodes.includes(c));
    if (!matchedCode) {
      return {
        matched: false,
        score: 0,
        reason: `No strict subject code match for [${asgtCodes.join(', ')}] in "${fileName}"`,
      };
    }
    const conflictingCode = detectedCodes.find((c) => !asgtCodes.includes(c));
    if (conflictingCode) {
      return {
        matched: false,
        score: 0,
        reason: `Conflicting subject code "${conflictingCode}" in "${fileName}"`,
      };
    }
  } else {
    // Even without an assignment code, reject generic codeless names like Assignment_1.pdf
    if (detectedCodes.length === 0) {
      return { matched: false, score: 0, reason: 'No subject code detected' };
    }
  }

  // 2. Check assignment number strictly (if title carries a number, require exact match)
  const cleanTitle = String(assignment.title || '').replace(/\s*\(.*?\)\s*$/, '').trim();
  const titleNums = cleanTitle.match(/\d+/g);
  if (titleNums && titleNums.length > 0) {
    const requiredNum = titleNums[titleNums.length - 1];
    const taskNums = extractTaskNumbers(combinedHeader, asgtCodes);
    if (!taskNums.includes(requiredNum)) {
      return {
        matched: false,
        score: 0,
        reason: `Assignment #${requiredNum} missing or conflicted in "${fileName}"`,
      };
    }
  }

  // 3. Check type/category compatibility (Lab vs Assignment vs Quiz, notes/draft exclusion)
  if (hasTypeConflict(cleanTitle, combinedHeader)) {
    return {
      matched: false,
      score: 0,
      reason: `Task type/category mismatch between "${cleanTitle}" and "${fileName}"`,
    };
  }

  // Compute deterministic confidence score
  let score = 70; // verified strict subject code + no conflict
  if (titleNums && titleNums.length > 0) score += 20;
  const titleCats = extractTaskCategories(cleanTitle);
  const fileCats = extractTaskCategories(combinedHeader);
  if (titleCats.some((c) => fileCats.includes(c))) score += 10;

  return {
    matched: true,
    score: Math.min(100, score),
    reason: `Strict subject code (${asgtCodes.join('/')}), number, and type matched "${fileName}"`,
  };
}

/**
 * Returns all candidate files (local and/or Google Drive) that strictly match the assignment
 */
function findStrictMatchingFiles(assignment, candidateFiles = []) {
  const matched = [];
  for (const file of candidateFiles || []) {
    const check = evaluateStrictFileMatchForAssignment(assignment, file);
    if (check.matched) {
      matched.push({ file, score: check.score, reason: check.reason });
    }
  }
  return matched.sort((a, b) => b.score - a.score);
}

/**
 * Retrieves all active Sidus deadlines that require FILE UPLOAD
 */
async function getPendingFileUploadDeadlines() {
  const allPending = await db.getPendingDeadlines();
  return (allPending || []).filter(
    (d) => /FILE UPLOAD/i.test(d.title) || /Type:\s*FILE UPLOAD/i.test(d.description || '')
  );
}

/**
 * Matches a file (by filename, caption, and optional extracted text) against active FILE UPLOAD assignments
 * with strict subject code conflict guards and mandatory subject verification.
 * 
 * @param {Object} params - { fileName, caption, extractedText }
 * @returns {Promise<{ matched: boolean, assignment: Object|null, score: number, reasoning: string, detectedSubjectCode?: string, availableDeadlines: Array }>}
 */
async function matchAssignmentForFile({ fileName = '', caption = '', extractedText = '' }) {
  const fileUploadDeadlines = await getPendingFileUploadDeadlines();

  if (fileUploadDeadlines.length === 0) {
    return {
      matched: false,
      assignment: null,
      score: 0,
      reasoning: 'No active FILE UPLOAD assignments found on Sidus ERP.',
      availableDeadlines: [],
    };
  }

  // 1. Normalize subject codes in filename, caption, and extracted text
  const normFileName = normalizeSubjectCodes(fileName);
  const normCaption = normalizeSubjectCodes(caption);
  const normExtractedText = normalizeSubjectCodes(extractedText);

  const fnameLower = normFileName.toLowerCase();
  const captionLower = normCaption.toLowerCase();
  const textLower = normExtractedText.toLowerCase();

  // 2. Extract any explicitly detected subject codes from filename and caption
  const detectedSubjectCodes = Array.from(
    new Set([
      ...extractSubjectCodes(fileName),
      ...extractSubjectCodes(caption),
    ])
  );

  console.log(`[Assignment Matcher] Evaluating "${fileName}" (Normalized: "${normFileName}", Detected Codes: [${detectedSubjectCodes.join(', ')}])`);

  // Rule 2: Strict Subject-Code Conflict Guard
  // If subject codes were detected in the file/caption, verify if any active assignment belongs to that code
  if (detectedSubjectCodes.length > 0) {
    const hasAnyMatchingSubject = fileUploadDeadlines.some((asgt) => {
      const asgtCodes = extractSubjectCodes(`${asgt.subject} ${asgt.assignment_id || asgt.assignmentId}`);
      return asgtCodes.some((code) => detectedSubjectCodes.includes(code));
    });

    if (!hasAnyMatchingSubject) {
      const detectedCodeStr = detectedSubjectCodes.join(', ');
      console.warn(`[Assignment Matcher] Subject code guard: Detected ${detectedCodeStr}, but no active FILE UPLOAD assignment exists on Sidus for ${detectedCodeStr}.`);
      return {
        matched: false,
        assignment: null,
        score: 0,
        reasoning: `Detected subject code ${detectedCodeStr}, but no active FILE UPLOAD assignment exists on Sidus for ${detectedCodeStr}.`,
        detectedSubjectCode: detectedCodeStr,
        availableDeadlines: fileUploadDeadlines,
      };
    }
  }

  const combinedContext = `${captionLower} ${fnameLower}`;
  let bestMatch = null;
  let highestScore = 0;
  let matchReason = '';

  for (const asgt of fileUploadDeadlines) {
    const strictCheck = evaluateStrictFileMatchForAssignment(asgt, { fileName, caption, extractedText });
    if (!strictCheck.matched) {
      continue;
    }

    const cleanTitle = asgt.title.replace(/\s*\(.*?\)\s*$/, '').trim();
    const titleLower = cleanTitle.toLowerCase();
    const subjectLower = asgt.subject.toLowerCase();
    const asgtCodes = extractAssignmentSubjectCodes(asgt);

    let score = 0;
    const reasons = [];
    let hasSubjectMatch = false;

    // Find subject aliases matching this assignment
    let subjectTokens = [...new Set(asgtCodes.map((c) => c.toLowerCase()))];
    for (const [subjCode, aliases] of Object.entries(SUBJECT_ALIASES)) {
      if (
        subjectLower.includes(subjCode) ||
        asgtCodes.includes(subjCode.toUpperCase()) ||
        aliases.some((a) => subjectLower.includes(a))
      ) {
        subjectTokens = [...new Set([...subjectTokens, ...aliases])];
        break;
      }
    }

    // A. Check for Subject Match in Caption (Highest priority)
    for (const token of subjectTokens) {
      if (captionLower.includes(token)) {
        score += 60;
        hasSubjectMatch = true;
        reasons.push(`caption matches subject '${token}'`);
        break;
      }
    }

    // B. Check for Subject Match in Filename
    for (const token of subjectTokens) {
      if (fnameLower.includes(token)) {
        score += 50;
        hasSubjectMatch = true;
        reasons.push(`filename matches subject '${token}'`);
        break;
      }
    }

    // Require strict subject code match in filename or caption
    if (!hasSubjectMatch) {
      continue;
    }

    // C. Check for Subject Match bonus in Document Text
    for (const token of subjectTokens) {
      if (textLower.includes(token)) {
        score += 15;
        reasons.push(`document text mentions '${token}'`);
        break;
      }
    }

    // D. Exact Assignment Number Match
    const titleNums = cleanTitle.match(/\d+/g);
    if (titleNums && titleNums.length > 0) {
      const requiredNum = titleNums[titleNums.length - 1];
      const capNums = extractTaskNumbers(caption, asgtCodes);
      const fileNums = extractTaskNumbers(fileName, asgtCodes);
      if (capNums.includes(requiredNum)) {
        score += 35;
        reasons.push(`caption includes exact assignment #${requiredNum}`);
      } else if (fileNums.includes(requiredNum)) {
        score += 30;
        reasons.push(`filename includes exact assignment #${requiredNum}`);
      }
    }

    // E. Title Keyword Match (e.g. 'lab', 'report', 'assignment')
    const titleWords = titleLower.split(/[\s_-]+/).filter((w) => w.length > 2);
    for (const w of titleWords) {
      if (combinedContext.includes(w)) {
        score += 15;
        reasons.push(`matched keyword '${w}'`);
        break;
      }
    }

    const finalScore = Math.min(100, Math.max(score, strictCheck.score));
    if (finalScore > highestScore) {
      highestScore = finalScore;
      bestMatch = asgt;
      matchReason = reasons.join('; ') || strictCheck.reason;
    }
  }

  // Minimum threshold of 50 points (with verified subject match) to consider it confident
  if (highestScore >= 50 && bestMatch) {
    return {
      matched: true,
      assignment: bestMatch,
      score: highestScore,
      reasoning: matchReason,
      availableDeadlines: fileUploadDeadlines,
    };
  }

  return {
    matched: false,
    assignment: null,
    score: highestScore,
    reasoning: matchReason || 'Could not confidently match to an active FILE UPLOAD assignment.',
    availableDeadlines: fileUploadDeadlines,
  };
}

module.exports = {
  SUBJECT_ALIASES,
  normalizeSubjectCodes,
  extractSubjectCodes,
  extractAssignmentSubjectCodes,
  extractTaskNumbers,
  extractTaskCategories,
  hasNumberConflict,
  hasTypeConflict,
  evaluateStrictFileMatchForAssignment,
  findStrictMatchingFiles,
  getPendingFileUploadDeadlines,
  matchAssignmentForFile,
};
