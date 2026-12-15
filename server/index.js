require('dotenv').config();
const express = require('express');
const cors = require('cors');
const app = express();
app.use(cors());
app.use(require('./cashfree'));
app.get('/', (_, res) => res.send('NGO backend OK'));
app.listen(process.env.PORT || 3000, () => console.log('Backend up'));
