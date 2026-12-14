-- Separate database for the automated test suite.
CREATE DATABASE fieldline_test OWNER fieldline;
-- Extra copies so several test runs (for example parallel work branches) never truncate each other's data.
CREATE DATABASE fieldline_test_1 OWNER fieldline;
CREATE DATABASE fieldline_test_2 OWNER fieldline;
CREATE DATABASE fieldline_test_3 OWNER fieldline;
CREATE DATABASE fieldline_test_4 OWNER fieldline;
CREATE DATABASE fieldline_test_5 OWNER fieldline;
CREATE DATABASE fieldline_test_6 OWNER fieldline;
