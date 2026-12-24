const globals = require("globals");

module.exports = [
  {
    ignores: [
      "node_modules/**",
      "index.js", // Obfuscated CypherX remote bootstrapper
      "tmp/**",
    ],
  },
  {
    files: ["src/**/*.js", "scripts/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-undef": "error",
    },
  },
];
