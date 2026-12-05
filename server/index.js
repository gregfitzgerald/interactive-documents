const config = require('./config');
const app = require('./app');

app.listen(config.port, () => {
  console.log(`Interactive Documents running at http://localhost:${config.port}`);
  console.log(`  Educator editor: http://localhost:${config.port}/editor/`);
  console.log(`  Student viewer:  http://localhost:${config.port}/view/<share token>`);
});
