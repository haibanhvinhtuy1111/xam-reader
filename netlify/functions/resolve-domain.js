'use strict';

const { wrapVercelHandler } = require('../lib/adapter');
const apiHandler = require('../../api/resolve-domain');

exports.handler = wrapVercelHandler(apiHandler);
