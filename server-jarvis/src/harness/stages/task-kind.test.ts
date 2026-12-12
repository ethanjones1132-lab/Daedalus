import { expect, test } from "bun:test";
import { classifyTaskKind, isFeatureRequest, meaningfulFileCount } from "./task-kind";

function classify(input: {
  message: string;
  fileCount: number;
  readOnly?: boolean;
  audit?: boolean;
  question?: boolean;
  seededFailingCheck?: boolean;
}) {
  return classifyTaskKind({
    message: input.message,
    fileCount: input.fileCount,
    readOnly: input.readOnly ?? false,
    audit: input.audit ?? false,
    question: input.question ?? false,
    seededFailingCheck: input.seededFailingCheck ?? false,
  });
}

test("an empty workspace asking for a new game is a build", () => {
  expect(classify({ message: "Build a browser game called Night Shift", fileCount: 0 })).toBe("build");
});

test("a build request that mentions a defect word is still a build in an empty workspace", () => {
  expect(classify({ message: "Build a game and make sure nothing is broken", fileCount: 0 })).toBe("build");
});

test("a request naming a bug in an existing workspace is a fix", () => {
  expect(classify({ message: "Repair the known scoring bug", fileCount: 3 })).toBe("fix");
});

test("a seeded failing check makes a fix", () => {
  expect(classify({ message: "Make the tests pass", fileCount: 2, seededFailingCheck: true })).toBe("fix");
  expect(classify({ message: "Get the tests passing", fileCount: 2, seededFailingCheck: true })).toBe("fix");
});

test("anything else on an existing workspace is a change", () => {
  expect(classify({ message: "Add a pause screen", fileCount: 4 })).toBe("change");
});

test("read-only and audit requests are review, questions are answer", () => {
  expect(classify({ message: "Inspect the parser", fileCount: 2, readOnly: true, question: false })).toBe("review");
  expect(classify({ message: "Audit the parser", fileCount: 2, audit: true })).toBe("review");
  expect(classify({ message: "Inspect the parser", fileCount: 2, readOnly: true, question: true })).toBe("answer");
});

test("errors in plural is not a defect word", () => {
  expect(classify({ message: "Show clear errors when input is bad", fileCount: 2 })).toBe("change");
});

test("requests describing something actually broken are fixes", () => {
  const messages = [
    "Fix the failing test in the parser",
    "The app crashes when I click save",
    "There is a bug in the cart total",
    "I get an error when saving the form",
    "It throws an error on empty input",
    "The build is broken",
    "Fix the wrong total on the invoice",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("fix");
  }
});

test("feature requests are changes even when they name errors or bugs", () => {
  const messages = [
    "Add error handling to the upload form",
    "Make the error messages clearer",
    "Add a bug report form",
    "Show an error page for 404s",
    "Please add a pause screen",
    "Can you implement dark mode",
    "Update the cart total to include tax",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("change");
  }
});

test("a feature opener that also says fix is a fix", () => {
  expect(classify({ message: "Add error handling and fix the upload crash", fileCount: 3 })).toBe("fix");
});

test("a feature opener overrides a seeded failing check, a non-opener does not", () => {
  expect(classify({ message: "Add tax to the cart total", fileCount: 3, seededFailingCheck: true })).toBe("change");
  expect(classify({ message: "Make the tests pass", fileCount: 2, seededFailingCheck: true })).toBe("fix");
  expect(classify({ message: "Update the report layout", fileCount: 3, seededFailingCheck: true })).toBe("fix");
});

test("an empty workspace build mentioning errors is still a build", () => {
  expect(classify({ message: "Build a snake game with error handling", fileCount: 0 })).toBe("build");
});

test("feature requests are recognised after politeness and as whole words", () => {
  expect(isFeatureRequest("Please add a pause screen")).toBe(true);
  expect(isFeatureRequest("Can you implement dark mode")).toBe(true);
  expect(isFeatureRequest("Let's add a pause screen")).toBe(true);
  expect(isFeatureRequest("Wire up the cart")).toBe(true);
  expect(isFeatureRequest("Address the error handling")).toBe(false);
  expect(isFeatureRequest("Update the cart total to include tax")).toBe(false);
});

test("meaningfulFileCount ignores scaffold files", () => {
  expect(meaningfulFileCount([".gitignore", "README.md"])).toBe(0);
  expect(meaningfulFileCount(["src/app.ts", "README.md"])).toBe(1);
  expect(meaningfulFileCount([".github/ci.yml", "LICENSE", "notes.txt"])).toBe(1);
  expect(meaningfulFileCount(["docs/readme.rst"])).toBe(0);
  expect(meaningfulFileCount([])).toBe(0);
});

test("defect reports that open with a verb the feature list used to catch are fixes", () => {
  for (const message of ["Build fails when I run it", "Show me why the export crashes", "Let me know why login crashes", "error: undefined is not a function when I click", "I'm getting a 500 error", "I get an error when saving the form"]) {
    expect(classify({ message, fileCount: 3 })).toBe("fix");
  }
});

test("feature requests that mention errors are changes", () => {
  for (const message of ["Handle errors when input is bad", "Update the form to show errors when input is bad", "Add a toast that shows an error message", "Update the API to return an error object for bad input", "Throw an error if the name is empty", "Show an error page for 404s"]) {
    expect(classify({ message, fileCount: 3 })).toBe("change");
  }
});

test("error-behaviour requests with an object-taking opener are changes", () => {
  const messages = [
    "Return an error when the user is not found",
    "Show an error message when the password is wrong",
    "Validate the email so wrong addresses are rejected",
    "Display a toast when the upload fails",
    "Handle the case where the request fails",
    "Throw an error when the config is missing",
    "Log the error and continue when parsing fails",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("change");
  }
});

test("plain defect reports are fixes", () => {
  const messages = [
    "Tests fail on Windows",
    "Login doesn't work",
    "The export is not working",
    "I can't log in",
    "The pagination is off by one",
    "The tests failed after the merge",
    "It errors out on empty input",
    "Show me why it crashes",
    "Handle the crash on save and fix the null check",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 3 })).toBe("fix");
  }
});

test("isFeatureRequest: build needs an object, odd spacing and apostrophes are handled", () => {
  expect(isFeatureRequest("Build a settings page")).toBe(true);
  expect(isFeatureRequest("Build fails when I run it")).toBe(false);
  expect(isFeatureRequest("Can  you   add a pause screen")).toBe(true);
  expect(isFeatureRequest("I\u2018d like you to add a menu")).toBe(true);
  expect(isFeatureRequest("")).toBe(false);
});

test("an empty folder request is build", () => {
  expect(classify({ message: "Make a command-line tool that counts words in a file", fileCount: 0 })).toBe("build");
});

test("should throw an error is not a defect", () => {
  const message = "Start a small library that parses colours; bad input should throw an error naming the problem";
  expect(classify({ message, fileCount: 0 })).toBe("build");
  expect(classify({ message, fileCount: 3 })).toBe("change");
});

test("an explanation request in an empty folder is not a build", () => {
  const messages = [
    "Explain how a word counter tallies words",
    "How do word counters tally words",
    "What does a word counter tally",
    "Why do word counters tally words",
    "Tell me how word counters tally words",
    "Describe how a word counter tallies words",
    "Show me how word counters tally words",
    "Does a word counter tally words",
    "Is a word counter tallying words",
    "Are word counters tallying words",
  ];
  for (const message of messages) {
    expect(classify({ message, fileCount: 0 })).toBe("change");
  }
  expect(classify({ message: "How does a word counter work?", fileCount: 0, question: true })).toBe("change");
});

test("a polite build request in an empty folder is a build even with a question mark", () => {
  expect(classify({ message: "Could you make a word counter?", fileCount: 0, question: true })).toBe("build");
  expect(classify({ message: "Can you make a word counter?", fileCount: 0, question: true })).toBe("build");
  expect(classify({ message: "Please make a word counter?", fileCount: 0, question: true })).toBe("build");
  expect(classify({ message: "Could you explain how a word counter works?", fileCount: 0, question: true })).toBe("change");
  expect(classify({ message: "Could you explain how a word counter works", fileCount: 0 })).toBe("change");
  expect(classify({ message: "Make a word counter?", fileCount: 0, question: true })).toBe("change");
});

test("a broken-error match only inside a should-throw span is not a fix", () => {
  // Control: the broken phrase on its own matches BROKEN_ERROR and is a fix.
  expect(classify({ message: "It returns an error when the input is empty", fileCount: 3 })).toBe("fix");
  // Here that same phrase sits inside the should...error span, so removing the span leaves no defect.
  expect(classify({ message: "For bad input the function should return a marker, but it returns an error", fileCount: 3 })).toBe("change");
});

test("a real broken error outside a should-throw span is a fix", () => {
  expect(classify({
    message: "The parser should throw an error for bad input, but it throws an error on empty input too",
    fileCount: 3,
  })).toBe("fix");
});
