'use strict';

const { wrapVercelHandler } = require('../lib/adapter');
const apiHandler = require('../../api/img');

exports.handler = wrapVercelHandler(apiHandler);
