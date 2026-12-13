-- Separate database for the automated test suite.
CREATE DATABASE jms_test OWNER jms;
-- Extra copies so several test runs (for example parallel work branches) never truncate each other's data.
CREATE DATABASE jms_test_1 OWNER jms;
CREATE DATABASE jms_test_2 OWNER jms;
CREATE DATABASE jms_test_3 OWNER jms;
CREATE DATABASE jms_test_4 OWNER jms;
CREATE DATABASE jms_test_5 OWNER jms;
CREATE DATABASE jms_test_6 OWNER jms;
