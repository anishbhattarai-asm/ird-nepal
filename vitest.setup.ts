// Run the suite as if the server were somewhere else: CBMS_TEST_TZ=America/New_York npm test
// (Assigning TZ at runtime works on Windows too, where a TZ variable set before start is ignored.)
if (process.env.CBMS_TEST_TZ) process.env.TZ = process.env.CBMS_TEST_TZ;
