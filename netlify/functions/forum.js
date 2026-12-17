'use strict';

const { wrapVercelHandler } = require('../lib/adapter');
const apiHandler = require('../../api/forum');

exports.handler = wrapVercelHandler(apiHandler);
