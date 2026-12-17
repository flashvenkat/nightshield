const args = process.argv.slice(2);
if (args[0] !== '--prompt' || args[2] !== '--prompt-permission-mode' || args[3] !== 'fail-on-ask' || args[4] !== '--format' || args[5] !== 'result-json') process.exit(2);
if (args[1] === 'hang') await new Promise(() => setInterval(() => {}, 1000));
else if (args[1] === 'fail') process.exit(7);
else console.log(JSON.stringify({ prompt: args[1], inheritedSecret: process.env.NIGHTSHIELD_TEST_SECRET ?? null }));
