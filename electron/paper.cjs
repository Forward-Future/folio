// Use the same paper for the built-in Word converter and the Advanced print preview.
const LETTER_COUNTRIES = new Set(["US", "CA", "MX", "CL", "CO", "VE", "PH", "GT", "PR", "CR", "PA", "DO", "SV", "NI", "HN"]);

function defaultPaper(region) {
  return !region || LETTER_COUNTRIES.has(region.toUpperCase()) ? "Letter" : "A4";
}

module.exports = { defaultPaper };
