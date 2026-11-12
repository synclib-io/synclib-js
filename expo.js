// @synclib-io/core/expo for bundlers that don't read package.json "exports"
// (Metro before Expo SDK 53). Same module as dist/expo.
module.exports = require('./dist/expo.js');
